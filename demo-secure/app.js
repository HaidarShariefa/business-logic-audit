"use strict";
const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const { HttpError, PayoutRejected } = require("./lib/errors");
const { createRateLimiter } = require("./lib/limits");
const session = require("./lib/session");
const ops = require("./lib/ops");

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const bodyOf = (req) => (isObject(req.body) ? req.body : {});
const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
// Only a plain string of digits counts as a number. Arrays and objects from the query string become 0.
const digits = (v, maxLength) => (typeof v === "string" && new RegExp(`^[0-9]{1,${maxLength}}$`).test(v) ? Number(v) : 0);
const KEY = /^[A-Za-z0-9_-]{8,64}$/;
const CODE = /^[A-Za-z0-9-]{3,40}$/;
const GIFT = /^GIFT-[0-9A-F]{16}$/;
const PHONE = /^\+[1-9][0-9]{7,14}$/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const WEBHOOK_TOLERANCE_SECONDS = 300;
const MAX_WITHDRAWAL_CENTS = 100000;
const OTP_MAX_ATTEMPTS = 5;
const DEFAULT_SMS_PREFIXES = ["+1", "+44", "+49"]; // only countries we serve: SMS to other countries is refused

// Everything the app talks to is passed in, so tests can replace the clock, the SMS provider and the payout.
function createApp({ db, payout, sms, config }) {
  const now = config.now ?? Date.now;
  const nowIso = () => new Date(now()).toISOString();
  const scale = config.rateLimitScale ?? 1;
  const log = config.log ?? ((event, fields = {}) => console.log(JSON.stringify({ at: nowIso(), event, ...fields })));

  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => { res.set("X-Content-Type-Options", "nosniff"); next(); });
  // The webhook needs the raw bytes to check the signature.
  app.use("/api/webhooks", express.raw({ type: "application/json", limit: "100kb" }));
  app.use(express.json({ limit: "20kb" }));
  app.use(express.static(path.join(__dirname, "public")));

  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const bad = (res, field) => res.status(400).json({ error: "invalid input", field });

  // The user comes from a signed token. Role and plan come from the database, so a change takes effect at once.
  const requireUser = wrap(async (req, res, next) => {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization || "");
    const id = match && session.verify(match[1], config.sessionSecret);
    const user = id && (await db.get("SELECT * FROM users WHERE id = ?", id));
    if (!user) return res.status(401).json({ error: "login required" });
    req.user = user;
    next();
  });
  const requireAdmin = (req, res, next) =>
    requireUser(req, res, () => (req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" })));

  const perUser = (max, windowMs) => createRateLimiter({ max: max * scale, windowMs, keyOf: (req) => req.user.id });
  const orderLimit = perUser(30, 60 * 1000);
  const giftLimit = perUser(10, 15 * 60 * 1000);
  const referralLimit = perUser(10, 60 * 60 * 1000);
  const withdrawLimit = perUser(10, 60 * 60 * 1000);
  const otpVerifyLimit = perUser(20, 15 * 60 * 1000);

  // Unpaid orders past their hold time give their tickets back. Done as its own step first, so that a request
  // that is then refused does not undo the expiry.
  const expireStaleOrders = () => db.transaction((tx) => ops.expireStale(tx, nowIso()));

  const idempotencyKey = (req) => {
    const key = req.get("idempotency-key");
    return KEY.test(key || "") ? key : null;
  };

  // ---------- catalog ----------

  app.get("/api/events", wrap(async (req, res) => {
    res.json(await db.all("SELECT id, title, price_cents, stock, max_per_user, starts_at FROM events WHERE stock > 0 AND starts_at > ? ORDER BY id LIMIT 100", nowIso()));
  }));

  // A price quote. The price always comes from the database.
  app.get("/api/quote", wrap(async (req, res) => {
    const qty = digits(req.query.qty, 2);
    const eventId = digits(req.query.event, 9);
    const event = eventId && (await db.get("SELECT id, price_cents, max_per_user FROM events WHERE id = ?", eventId));
    if (!event) return res.status(404).json({ error: "no such event" });
    if (!isInt(qty, 1, event.max_per_user)) return bad(res, "qty");
    res.json({ unit_cents: event.price_cents, qty, total_cents: event.price_cents * qty });
  }));

  // ---------- orders ----------

  // The client sends WHAT it wants (event, quantity, coupon). The server decides the price, the discount and the
  // state. All the checks and writes happen as one step, so parallel requests cannot oversell or reuse a coupon.
  app.post("/api/orders", requireUser, orderLimit, wrap(async (req, res) => {
    const key = idempotencyKey(req);
    if (!key) return bad(res, "Idempotency-Key");
    const { eventId, qty, coupon } = bodyOf(req);
    if (!isInt(eventId, 1, 2 ** 31)) return bad(res, "eventId");
    if (!isInt(qty, 1, 10)) return bad(res, "qty");
    if (coupon !== undefined && !(typeof coupon === "string" && CODE.test(coupon))) return bad(res, "coupon");
    const code = coupon === undefined ? null : coupon.toUpperCase();
    const uid = req.user.id;
    await expireStaleOrders();

    const { order, replay } = await db.transaction((tx) => {
      const existing = tx.get("SELECT * FROM orders WHERE user_id = ? AND idempotency_key = ?", uid, key);
      if (existing) {
        if (existing.event_id !== eventId || existing.qty !== qty || (existing.coupon ?? null) !== code) throw new HttpError(409, "idempotency key reused for a different order");
        return { order: existing, replay: true };
      }
      const t = nowIso();
      const event = tx.get("SELECT * FROM events WHERE id = ?", eventId);
      if (!event) throw new HttpError(404, "no such event");
      if (event.starts_at <= t) throw new HttpError(409, "this event has started");
      // Unpaid orders hold tickets, so each person may hold only a few at once.
      if (tx.get("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND status = 'pending'", uid).n >= ops.MAX_PENDING_ORDERS) throw new HttpError(409, "pay for or cancel your pending orders first");
      // The per-person limit counts every order they hold for this event, not just this request.
      const held = tx.get("SELECT COALESCE(SUM(qty), 0) AS n FROM orders WHERE user_id = ? AND event_id = ? AND status IN ('pending', 'paid')", uid, eventId).n;
      if (held + qty > event.max_per_user) throw new HttpError(409, "ticket limit reached");
      if (tx.run("UPDATE events SET stock = stock - ? WHERE id = ? AND stock >= ?", qty, eventId, qty).changes !== 1) throw new HttpError(409, "sold out");

      let discount = 0;
      const subtotal = event.price_cents * qty;
      if (code) {
        const c = tx.get("SELECT * FROM coupons WHERE code = ?", code);
        // Same answer for a code that does not exist and one that is used up or expired, so codes cannot be probed.
        if (!c) throw new HttpError(409, "coupon not available");
        // One conditional statement checks the cap and the expiry and counts the use.
        if (tx.run("UPDATE coupons SET used = used + 1 WHERE code = ? AND used < max_uses AND (expires_at IS NULL OR expires_at > ?)", code, t).changes !== 1) {
          throw new HttpError(409, "coupon not available");
        }
        discount = Math.round((subtotal * c.percent) / 100);
      }
      const r = tx.run(
        `INSERT INTO orders (user_id, event_id, qty, unit_price_cents, discount_cents, total_cents, status, coupon, idempotency_key, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        uid, eventId, qty, event.price_cents, discount, subtotal - discount, code, key, t, new Date(now() + ops.ORDER_HOLD_MS).toISOString()
      );
      const orderId = Number(r.lastInsertRowid);
      if (code) {
        try {
          tx.run("INSERT INTO coupon_uses (code, user_id, order_id) VALUES (?, ?, ?)", code, uid, orderId); // once per person
        } catch (err) {
          if (/UNIQUE constraint failed: coupon_uses/.test(err.message)) throw new HttpError(409, "you already used this coupon");
          throw err;
        }
      }
      return { order: tx.get("SELECT * FROM orders WHERE id = ?", orderId), replay: false };
    });
    res.status(replay ? 200 : 201).json(publicOrder(order));
  }));

  const orderId = (req) => digits(req.params.id, 9);
  const publicOrder = (o) => ({ id: o.id, event_id: o.event_id, qty: o.qty, total_cents: o.total_cents, discount_cents: o.discount_cents, status: o.status, expires_at: o.expires_at });

  app.get("/api/orders/:id", requireUser, wrap(async (req, res) => {
    const order = orderId(req) && (await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", orderId(req), req.user.id));
    if (!order) return res.status(404).json({ error: "not found" });
    res.json(publicOrder(order));
  }));

  // Where the payment page sends people back to. It only shows the state. It never changes it:
  // an order becomes paid by our own credit payment or by the signed webhook, nothing else.
  app.get("/checkout/success", requireUser, wrap(async (req, res) => {
    const id = digits(req.query.order, 9);
    const order = id && (await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", id, req.user.id));
    if (!order) return res.status(404).json({ error: "not found" });
    res.json({ status: order.status });
  }));

  app.post("/api/orders/:id/pay-with-credits", requireUser, wrap(async (req, res) => {
    const id = orderId(req);
    if (!id) return res.status(404).json({ error: "not found" });
    await expireStaleOrders();
    const paid = await db.transaction((tx) => {
      const t = nowIso();
      const order = tx.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", id, req.user.id);
      if (!order) throw new HttpError(404, "not found");
      if (order.status !== "pending") throw new HttpError(409, "order is not pending");
      // Store credit is spent first. Money the user paid in covers the rest.
      const balances = tx.get("SELECT credit_cents, cash_cents FROM users WHERE id = ?", req.user.id);
      const fromCredit = Math.min(balances.credit_cents, order.total_cents);
      const fromCash = order.total_cents - fromCredit;
      if (fromCash > balances.cash_cents) throw new HttpError(402, "not enough credit");
      if (fromCredit > 0) ops.move(tx, t, { userId: req.user.id, balance: "credit", delta: -fromCredit, reason: "order_payment", ref: String(id) });
      if (fromCash > 0) ops.move(tx, t, { userId: req.user.id, balance: "cash", delta: -fromCash, reason: "order_payment", ref: String(id) });
      if (!ops.markPaid(tx, t, order, order.total_cents)) throw new HttpError(409, "order is not pending");
      return tx.get("SELECT * FROM orders WHERE id = ?", id);
    });
    res.json(publicOrder(paid));
  }));

  // Cancel: a pending order just gives its tickets back. A paid order is refunded what it paid, once, as store credit.
  app.post("/api/orders/:id/cancel", requireUser, wrap(async (req, res) => {
    const id = orderId(req);
    if (!id) return res.status(404).json({ error: "not found" });
    const result = await db.transaction((tx) => {
      const t = nowIso();
      const order = tx.get("SELECT * FROM orders WHERE id = ? AND user_id = ?", id, req.user.id);
      if (!order) throw new HttpError(404, "not found");
      const event = tx.get("SELECT starts_at FROM events WHERE id = ?", order.event_id);
      // Paid tickets can be cancelled until 24 hours before the event.
      if (order.status === "paid" && Date.parse(event.starts_at) - now() < ops.REFUND_CLOSES_BEFORE_START_MS) throw new HttpError(409, "the refund window has closed");
      if (tx.run("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status IN ('pending', 'paid')", id).changes !== 1) {
        throw new HttpError(409, "order cannot be cancelled");
      }
      const refund = order.status === "paid" ? order.paid_cents - order.refunded_cents : 0;
      if (refund > 0) {
        tx.run("UPDATE orders SET refunded_cents = refunded_cents + ? WHERE id = ?", refund, id);
        ops.move(tx, t, { userId: req.user.id, balance: "credit", delta: refund, reason: "order_cancelled", ref: String(id), actorId: req.user.id });
      }
      ops.releaseOrder(tx, order);
      if (order.status === "paid") ops.revokeReferralBonus(tx, t, order);
      return { status: "cancelled", refunded_cents: refund };
    });
    res.json(result);
  }));

  // Support refunds. Admin only, never more than was paid, every one recorded with who did it and why.
  app.post("/api/admin/orders/:id/refund", requireAdmin, wrap(async (req, res) => {
    const id = orderId(req);
    const { amountCents, reason } = bodyOf(req);
    if (!id) return res.status(404).json({ error: "not found" });
    if (!isInt(amountCents, 1, 10_000_000)) return bad(res, "amountCents");
    if (typeof reason !== "string" || reason.length < 3 || reason.length > 200) return bad(res, "reason");
    const result = await db.transaction((tx) => {
      const t = nowIso();
      const order = tx.get("SELECT * FROM orders WHERE id = ?", id);
      if (!order) throw new HttpError(404, "not found");
      const ok = tx.run("UPDATE orders SET refunded_cents = refunded_cents + ? WHERE id = ? AND status = 'paid' AND refunded_cents + ? <= paid_cents", amountCents, id, amountCents);
      if (ok.changes !== 1) throw new HttpError(409, "refund not allowed: the order is not paid or the amount is more than was paid");
      ops.move(tx, t, { userId: order.user_id, balance: "credit", delta: amountCents, reason: `refund: ${reason}`, ref: String(id), actorId: req.user.id });
      const after = tx.get("SELECT * FROM orders WHERE id = ?", id);
      if (after.refunded_cents === after.paid_cents && tx.run("UPDATE orders SET status = 'refunded' WHERE id = ? AND status = 'paid'", id).changes === 1) {
        ops.releaseOrder(tx, order);
        ops.revokeReferralBonus(tx, t, order);
      }
      return { refunded_cents: after.refunded_cents, paid_cents: after.paid_cents };
    });
    res.json(result);
  }));

  // ---------- credits, gifts and bonuses ----------

  app.post("/api/gift-cards/redeem", requireUser, giftLimit, wrap(async (req, res) => {
    const code = bodyOf(req).code;
    if (typeof code !== "string" || !GIFT.test(code)) return bad(res, "code");
    const added = await db.transaction((tx) => {
      const claimed = tx.run("UPDATE gift_cards SET redeemed = 1, redeemed_by = ? WHERE code = ? AND redeemed = 0", req.user.id, code);
      if (claimed.changes !== 1) throw new HttpError(409, "invalid or already used");
      const card = tx.get("SELECT amount_cents FROM gift_cards WHERE code = ?", code);
      // The card and the credit move together: a crash between them cannot burn the card.
      ops.move(tx, nowIso(), { userId: req.user.id, balance: "credit", delta: card.amount_cents, reason: "gift_card", ref: code });
      return card.amount_cents;
    });
    res.json({ added_cents: added });
  }));

  // Claiming records who referred you. Nothing is paid yet: the bonus is paid when your first order is paid.
  app.post("/api/referral/claim", requireUser, referralLimit, wrap(async (req, res) => {
    if (!req.user.phone) return res.status(403).json({ error: "verify your phone number first" });
    const code = bodyOf(req).code;
    if (typeof code !== "string" || !CODE.test(code)) return bad(res, "code");
    await db.transaction((tx) => {
      const referrer = tx.get("SELECT id FROM users WHERE referral_code = ?", code.toUpperCase());
      if (!referrer) throw new HttpError(404, "unknown code");
      if (referrer.id === req.user.id) throw new HttpError(409, "you cannot refer yourself");
      const paidBefore = tx.get("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND (paid_cents > 0 OR status IN ('paid', 'refunded'))", req.user.id).n; // cancelling a paid order does not make someone new again
      if (paidBefore > 0) throw new HttpError(409, "referral codes are for new customers");
      try {
        tx.run("INSERT INTO referral_claims (referee_id, referrer_id) VALUES (?, ?)", req.user.id, referrer.id);
      } catch (err) {
        if (/UNIQUE constraint failed: referral_claims/.test(err.message)) throw new HttpError(409, "you already claimed a referral");
        throw err;
      }
    });
    res.status(202).json({ status: "pending", note: "the bonus is paid when your first order is paid" });
  }));

  app.post("/api/trial/start", requireUser, wrap(async (req, res) => {
    if (!req.user.phone) return res.status(403).json({ error: "verify your phone number first" });
    const ends = new Date(now() + 14 * 24 * 3600 * 1000).toISOString();
    const r = await db.run("UPDATE users SET plan = 'pro', trial_used = 1, trial_ends = ? WHERE id = ? AND trial_used = 0 AND plan = 'free'", ends, req.user.id);
    if (r.changes !== 1) return res.status(409).json({ error: "trial not available" });
    res.json({ plan: "pro", ends });
  }));

  // Cash-out is limited to money the user paid in (cash balance), never store credit. The balance is debited first,
  // atomically, and only then is the payout sent. If the payout fails, the debit is reversed.
  app.post("/api/wallet/withdraw", requireUser, withdrawLimit, wrap(async (req, res) => {
    const key = idempotencyKey(req);
    if (!key) return bad(res, "Idempotency-Key");
    const { amountCents } = bodyOf(req);
    if (!isInt(amountCents, 100, MAX_WITHDRAWAL_CENTS)) return bad(res, "amountCents");
    const { withdrawal, fresh } = await db.transaction((tx) => {
      const existing = tx.get("SELECT * FROM withdrawals WHERE user_id = ? AND idempotency_key = ?", req.user.id, key);
      if (existing) {
        if (existing.amount_cents !== amountCents) throw new HttpError(409, "idempotency key reused for a different amount");
        return { withdrawal: existing, fresh: false };
      }
      // Card top-ups are held for 3 days before they can be cashed out, so a chargeback can still be caught.
      const t = nowIso();
      const held = tx.get("SELECT COALESCE(SUM(delta_cents), 0) AS n FROM ledger WHERE user_id = ? AND balance = 'cash' AND reason = 'top_up' AND at > ?", req.user.id, new Date(now() - ops.TOPUP_HOLD_MS).toISOString()).n;
      const cash = tx.get("SELECT cash_cents AS v FROM users WHERE id = ?", req.user.id).v;
      if (cash - held < amountCents) throw new HttpError(402, "not enough withdrawable cash (recent top-ups are on hold)");
      ops.move(tx, t, { userId: req.user.id, balance: "cash", delta: -amountCents, reason: "withdrawal", ref: key });
      const r = tx.run("INSERT INTO withdrawals (user_id, amount_cents, status, idempotency_key) VALUES (?, ?, 'pending', ?)", req.user.id, amountCents, key);
      return { withdrawal: tx.get("SELECT * FROM withdrawals WHERE id = ?", Number(r.lastInsertRowid)), fresh: true };
    });
    if (!fresh) return res.status(200).json({ id: withdrawal.id, status: withdrawal.status, amount_cents: withdrawal.amount_cents });
    try {
      await payout.send(req.user.id, amountCents, withdrawal.id); // the withdrawal id is the provider's idempotency key
    } catch (err) {
      if (!(err instanceof PayoutRejected)) {
        // Unknown outcome (for example a timeout): the money may already have left. Do NOT put it back.
        // The withdrawal stays pending until a person checks the provider and resolves it (see the admin routes).
        log("payout_unknown", { withdrawal: withdrawal.id });
        return res.status(202).json({ id: withdrawal.id, status: "pending", note: "we are confirming this payout" });
      }
      log("payout_rejected", { withdrawal: withdrawal.id });
      await failWithdrawal(withdrawal.id);
      return res.status(502).json({ error: "payout failed, nothing was taken" });
    }
    await db.run("UPDATE withdrawals SET status = 'paid' WHERE id = ? AND status = 'pending'", withdrawal.id);
    res.status(201).json({ id: withdrawal.id, status: "paid", amount_cents: amountCents });
  }));

  // Marks a pending withdrawal failed and returns the money, once.
  const failWithdrawal = (id, actorId = null) => db.transaction((tx) => {
    const w = tx.get("SELECT * FROM withdrawals WHERE id = ?", id);
    if (w && tx.run("UPDATE withdrawals SET status = 'failed' WHERE id = ? AND status = 'pending'", id).changes === 1) {
      ops.move(tx, nowIso(), { userId: w.user_id, balance: "cash", delta: w.amount_cents, reason: "withdrawal_reversed", ref: w.idempotency_key, actorId }); // null = the system, otherwise the admin who settled it
    }
  });

  // Support looks at the provider's dashboard and settles payouts whose outcome was unknown.
  app.get("/api/admin/withdrawals/pending", requireAdmin, wrap(async (req, res) => {
    res.json(await db.all("SELECT id, user_id, amount_cents FROM withdrawals WHERE status = 'pending' ORDER BY id LIMIT 100"));
  }));

  app.post("/api/admin/withdrawals/:id/resolve", requireAdmin, wrap(async (req, res) => {
    const id = digits(req.params.id, 9);
    const outcome = bodyOf(req).outcome;
    if (!id) return res.status(404).json({ error: "not found" });
    if (outcome !== "paid" && outcome !== "failed") return bad(res, "outcome");
    if (outcome === "failed") await failWithdrawal(id, req.user.id);
    else await db.run("UPDATE withdrawals SET status = 'paid' WHERE id = ? AND status = 'pending'", id);
    const w = await db.get("SELECT id, status FROM withdrawals WHERE id = ?", id);
    if (!w) return res.status(404).json({ error: "not found" });
    log("withdrawal_resolved", { id, outcome, admin: req.user.id });
    res.json(w);
  }));

  // ---------- payments ----------

  // How an order becomes paid by card, and how top-ups arrive. The signature proves WHO sent the event. Everything
  // else is checked too: it is recent, it is new (each event id is applied once), and the amount and currency
  // match what we expected.
  app.post("/api/webhooks/payment", wrap(async (req, res) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) return res.status(400).json({ error: "bad request" });
    const given = String(req.headers["x-signature"] || "");
    if (!/^[0-9a-f]{64}$/.test(given)) return res.status(400).json({ error: "bad signature" });
    const expected = crypto.createHmac("sha256", config.webhookSecret).update(raw).digest();
    if (!crypto.timingSafeEqual(Buffer.from(given, "hex"), expected)) return res.status(400).json({ error: "bad signature" });

    let event;
    try { event = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "bad request" }); }
    if (!isObject(event) || typeof event.id !== "string" || event.id.length < 1 || event.id.length > 100 || typeof event.type !== "string" || !isInt(event.created, 1, 4e9)) {
      return res.status(400).json({ error: "bad request" });
    }
    if (Math.abs(now() / 1000 - event.created) > WEBHOOK_TOLERANCE_SECONDS) return res.status(400).json({ error: "event too old" });
    // Test events and live events must never mix: an event for the other mode is acknowledged and ignored.
    if (typeof event.livemode !== "boolean") return res.status(400).json({ error: "bad request" });
    if (event.livemode !== (config.livemode ?? true)) return res.json({ received: true, outcome: "ignored" });

    const outcome = await db.transaction((tx) => {
      const t = nowIso();
      // The event id is the primary key: a replay or a provider retry changes nothing.
      if (tx.run("INSERT OR IGNORE INTO webhook_events (event_id, type, received_at) VALUES (?, ?, ?)", event.id, event.type, t).changes !== 1) return "duplicate";
      const issue = (reason, ref = event.id) => { tx.run("INSERT INTO payment_issues (event_id, reason, at) VALUES (?, ?, ?)", ref, reason, t); return "needs-review"; };

      if (event.type === "wallet.topup") {
        if (!isInt(event.user_id, 1, 2 ** 31) || !isInt(event.amount_cents, 100, 1_000_000) || event.currency !== "usd") throw new HttpError(400, "bad request");
        if (!tx.get("SELECT 1 AS x FROM users WHERE id = ?", event.user_id)) return issue("top-up for an unknown user");
        ops.move(tx, t, { userId: event.user_id, balance: "cash", delta: event.amount_cents, reason: "top_up", ref: event.id });
        return "applied";
      }
      if (event.type === "payment.succeeded") {
        if (!isInt(event.order_id, 1, 2 ** 31) || !isInt(event.amount_cents, 1, 100_000_000) || event.currency !== "usd") throw new HttpError(400, "bad request");
        const order = tx.get("SELECT * FROM orders WHERE id = ?", event.order_id);
        if (!order) return issue("payment for an unknown order");
        if (order.total_cents !== event.amount_cents) return issue("paid amount does not match the order");
        if (!ops.markPaid(tx, t, order, event.amount_cents)) return issue(`payment for an order that is ${order.status}`);
        return "applied";
      }
      if (event.type === "payment.refunded" || event.type === "payment.disputed") {
        if (!isInt(event.order_id, 1, 2 ** 31)) throw new HttpError(400, "bad request");
        const order = tx.get("SELECT * FROM orders WHERE id = ?", event.order_id);
        if (!order) return issue(`${event.type} for an unknown order`);
        // A refund must cover exactly what was paid. Partial card refunds are not supported: a person decides.
        if (event.type === "payment.refunded" && event.amount_cents !== order.paid_cents) return issue("refund amount does not match what was paid");
        // The money went back to the card (or was taken by the bank), so the ticket is cancelled and returned. An order that
        // already had part of its money refunded as store credit is NOT overwritten: that would pay it out twice.
        if (tx.run("UPDATE orders SET status = 'refunded', refunded_cents = paid_cents WHERE id = ? AND status = 'paid' AND refunded_cents = 0", order.id).changes !== 1) {
          return issue(`${event.type} for an order that is ${order.status} or was already refunded`);
        }
        ops.releaseOrder(tx, order);
        ops.revokeReferralBonus(tx, t, order);
        return "applied";
      }
      if (event.type === "wallet.topup_reversed") {
        // A top-up was charged back. Take back what is still there and flag any shortfall for a person.
        if (typeof event.topup_event_id !== "string" || event.topup_event_id.length > 100) throw new HttpError(400, "bad request");
        const topup = tx.get("SELECT user_id, delta_cents FROM ledger WHERE reason = 'top_up' AND ref = ?", event.topup_event_id);
        if (!topup) return issue("reversal of an unknown top-up");
        // "Already reversed" is remembered in the ledger or, when nothing was left to take, by the marker row in payment_issues.
        if (tx.get("SELECT 1 AS x FROM ledger WHERE reason IN ('top_up_reversed', 'top_up_reversed_credit') AND ref = ?", event.topup_event_id)
          || tx.get("SELECT 1 AS x FROM payment_issues WHERE event_id = ?", `reversal:${event.topup_event_id}`)) return issue("top-up already reversed");
        const balances = tx.get("SELECT cash_cents, credit_cents FROM users WHERE id = ?", topup.user_id);
        const takeCash = Math.min(balances.cash_cents, topup.delta_cents);
        if (takeCash > 0) ops.move(tx, t, { userId: topup.user_id, balance: "cash", delta: -takeCash, reason: "top_up_reversed", ref: event.topup_event_id });
        // Cash that was already turned into store credit (pay with cash, then cancel for credit) is taken back too.
        const takeCredit = Math.min(balances.credit_cents, topup.delta_cents - takeCash);
        if (takeCredit > 0) ops.move(tx, t, { userId: topup.user_id, balance: "credit", delta: -takeCredit, reason: "top_up_reversed_credit", ref: event.topup_event_id });
        const short = topup.delta_cents - takeCash - takeCredit;
        return short > 0 ? issue(`chargeback: ${short} cents of the top-up were already spent or withdrawn`, `reversal:${event.topup_event_id}`) : "applied";
      }
      return "ignored";
    });
    res.json({ received: true, outcome });
  }));

  // ---------- accounts and organizers ----------

  app.patch("/api/profile", requireUser, wrap(async (req, res) => {
    const body = bodyOf(req);
    if (Object.keys(body).some((k) => k !== "email")) return bad(res, "profile");
    if (typeof body.email !== "string" || body.email.length > 254 || !EMAIL.test(body.email)) return bad(res, "email");
    await db.run("UPDATE users SET email = ? WHERE id = ?", body.email, req.user.id);
    res.json({ ok: true });
  }));

  // The plan limit is enforced here, in the same step that creates the event.
  app.post("/api/events", requireUser, wrap(async (req, res) => {
    const { title, priceCents, stock, startsAt } = bodyOf(req);
    if (typeof title !== "string" || title.length < 1 || title.length > 100) return bad(res, "title");
    if (!isInt(priceCents, 100, 1_000_000)) return bad(res, "priceCents");
    if (!isInt(stock, 1, 10000)) return bad(res, "stock");
    const start = typeof startsAt === "string" && startsAt.length <= 40 ? Date.parse(startsAt) : NaN;
    if (!Number.isFinite(start) || start < now() + 2 * 24 * 3600 * 1000 || start > now() + 2 * 365 * 24 * 3600 * 1000) return bad(res, "startsAt");
    const id = await db.transaction((tx) => {
      const limit = ops.effectivePlan(req.user, nowIso()) === "pro" ? ops.PRO_PLAN_EVENTS : ops.FREE_PLAN_EVENTS;
      const mine = tx.get("SELECT COUNT(*) AS n FROM events WHERE organizer_id = ?", req.user.id).n;
      if (mine >= limit) throw new HttpError(403, "event limit reached for your plan");
      return Number(tx.run("INSERT INTO events (organizer_id, title, price_cents, stock, starts_at) VALUES (?, ?, ?, ?, ?)", req.user.id, title, priceCents, stock, new Date(start).toISOString()).lastInsertRowid);
    });
    res.status(201).json({ id });
  }));

  // One-time codes cost real money, so every limit is counted in the database in the same step that records the send:
  // per user, per phone number and for the whole app per day. A code expires and allows a few guesses.
  app.post("/api/otp/send", requireUser, wrap(async (req, res) => {
    const phone = bodyOf(req).phone;
    if (typeof phone !== "string" || !PHONE.test(phone)) return bad(res, "phone");
    if (!(config.smsAllowedPrefixes ?? DEFAULT_SMS_PREFIXES).some((p) => phone.startsWith(p))) return bad(res, "phone");
    const code = String(crypto.randomInt(100000, 1000000));
    await db.transaction((tx) => {
      const t = nowIso();
      const hourAgo = new Date(now() - 3600 * 1000).toISOString();
      const dayAgo = new Date(now() - 24 * 3600 * 1000).toISOString();
      if (tx.get("SELECT COUNT(*) AS n FROM sms_log WHERE user_id = ? AND at > ?", req.user.id, hourAgo).n >= 3) throw new HttpError(429, "too many codes requested");
      if (tx.get("SELECT COUNT(*) AS n FROM sms_log WHERE phone = ? AND at > ?", phone, hourAgo).n >= 3) throw new HttpError(429, "too many codes requested");
      if (tx.get("SELECT COUNT(*) AS n FROM sms_log WHERE at > ?", dayAgo).n >= (config.smsDailyCap ?? 1000)) throw new HttpError(503, "sms is paused, try later");
      tx.run("INSERT INTO sms_log (user_id, phone, at) VALUES (?, ?, ?)", req.user.id, phone, t);
      const hash = crypto.createHash("sha256").update(`${req.user.id}:${code}`).digest("hex");
      tx.run("INSERT OR REPLACE INTO otp_codes (user_id, phone, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0)", req.user.id, phone, hash, new Date(now() + 10 * 60 * 1000).toISOString());
    });
    try {
      await sms.send(phone, `Your ticket shop code is ${code}`);
    } catch {
      log("sms_failed");
    }
    res.json({ sent: true });
  }));

  app.post("/api/otp/verify", requireUser, otpVerifyLimit, wrap(async (req, res) => {
    const code = bodyOf(req).code;
    if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) return bad(res, "code");
    const result = await db.transaction((tx) => {
      const row = tx.get("SELECT * FROM otp_codes WHERE user_id = ?", req.user.id);
      if (!row || row.expires_at <= nowIso()) throw new HttpError(410, "code expired, request a new one");
      // Count the attempt first, in the same statement that checks the cap.
      if (tx.run("UPDATE otp_codes SET attempts = attempts + 1 WHERE user_id = ? AND attempts < ?", req.user.id, OTP_MAX_ATTEMPTS).changes !== 1) throw new HttpError(429, "too many attempts, request a new code");
      const given = crypto.createHash("sha256").update(`${req.user.id}:${code}`).digest();
      if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hash, "hex"))) return { ok: false };
      tx.run("DELETE FROM otp_codes WHERE user_id = ?", req.user.id);
      try {
        tx.run("UPDATE users SET phone = ? WHERE id = ?", row.phone, req.user.id); // one account per number
      } catch (err) {
        if (/UNIQUE constraint failed: users.phone/.test(err.message)) throw new HttpError(409, "this number is already used by another account");
        throw err;
      }
      return { ok: true };
    });
    if (!result.ok) return res.status(400).json({ error: "wrong code" });
    res.json({ verified: true });
  }));

  // ---------- errors ----------

  // Clients get a short generic message. Rule refusals (HttpError) carry their own safe text.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === "entity.too.large") return res.status(413).json({ error: "too large" });
    if (err.type === "entity.parse.failed" || err.type === "encoding.unsupported") return res.status(400).json({ error: "invalid json" });
    log("server_error", { route: `${req.method} ${req.route?.path}`, name: err.name, message: String(err.message).slice(0, 120) });
    res.status(500).json({ error: "server error" });
  });

  return app;
}

module.exports = { createApp };
