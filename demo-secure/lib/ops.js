"use strict";
// Money and state changes. Every function takes the open transaction `tx` and uses conditional UPDATEs, so a
// change either happens exactly once or not at all, and the database constraints are the last line of defence.
const { HttpError } = require("./errors");

const REFERRAL_BONUS_CENTS = 1000;
const REFERRAL_CAP_PER_REFERRER = 20;
const REFERRAL_MIN_PAID_CENTS = 1000; // a free or tiny order does not qualify
const TOPUP_HOLD_MS = 72 * 3600 * 1000; // card top-ups cannot be cashed out for 3 days (chargeback window)
const REFUND_CLOSES_BEFORE_START_MS = 24 * 3600 * 1000;
const MAX_PENDING_ORDERS = 5;
const ORDER_HOLD_MS = 15 * 60 * 1000;
const FREE_PLAN_EVENTS = 3;
const PRO_PLAN_EVENTS = 50;

// Fixed statements per balance. No SQL is ever built from a variable.
const BALANCES = {
  credit: {
    add: "UPDATE users SET credit_cents = credit_cents + ? WHERE id = ? AND credit_cents + ? >= 0",
    read: "SELECT credit_cents AS v FROM users WHERE id = ?",
  },
  cash: {
    add: "UPDATE users SET cash_cents = cash_cents + ? WHERE id = ? AND cash_cents + ? >= 0",
    read: "SELECT cash_cents AS v FROM users WHERE id = ?",
  },
};

// Change a balance and write the ledger line. A debit that would go below zero changes no row and is refused.
function move(tx, nowIso, { userId, balance, delta, reason, ref = null, actorId = null }) {
  if (!Number.isSafeInteger(delta) || delta === 0) throw new Error("bad amount");
  const sql = BALANCES[balance];
  if (tx.run(sql.add, delta, userId, delta).changes !== 1) throw new HttpError(402, "not enough credit");
  const after = tx.get(sql.read, userId).v;
  tx.run(
    "INSERT INTO ledger (user_id, balance, delta_cents, balance_after_cents, reason, ref, actor_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    userId, balance, delta, after, reason, ref, actorId, nowIso
  );
}

// Give back what an order was holding: the tickets, and the coupon use.
function releaseOrder(tx, order) {
  tx.run("UPDATE events SET stock = stock + ? WHERE id = ?", order.qty, order.event_id);
  if (order.coupon && tx.run("DELETE FROM coupon_uses WHERE order_id = ?", order.id).changes === 1) {
    tx.run("UPDATE coupons SET used = used - 1 WHERE code = ?", order.coupon);
  }
}

// Unpaid orders do not hold tickets forever.
function expireStale(tx, nowIso) {
  const stale = tx.all("SELECT * FROM orders WHERE status = 'pending' AND expires_at <= ? LIMIT 100", nowIso);
  for (const order of stale) {
    if (tx.run("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'", order.id).changes === 1) {
      releaseOrder(tx, order);
    }
  }
}

// Pending -> paid, once. Returns false if the order was no longer pending.
function markPaid(tx, nowIso, order, paidCents) {
  const flipped = tx.run("UPDATE orders SET status = 'paid', paid_cents = ? WHERE id = ? AND status = 'pending'", paidCents, order.id);
  if (flipped.changes !== 1) return false;
  grantReferralBonus(tx, nowIso, order, paidCents);
  return true;
}

// The referral bonus is paid after the referred person's first qualifying paid order, once, up to a cap per referrer.
function grantReferralBonus(tx, nowIso, order, paidCents) {
  const refereeId = order.user_id;
  if (paidCents < REFERRAL_MIN_PAID_CENTS) return;
  const claim = tx.get("SELECT * FROM referral_claims WHERE referee_id = ? AND status = 'pending'", refereeId);
  if (!claim) return;
  const already = tx.get("SELECT COUNT(*) AS n FROM referral_claims WHERE referrer_id = ? AND status = 'paid'", claim.referrer_id).n;
  const next = already >= REFERRAL_CAP_PER_REFERRER ? "capped" : "paid";
  if (tx.run("UPDATE referral_claims SET status = ?, qualifying_order_id = ? WHERE referee_id = ? AND status = 'pending'", next, order.id, refereeId).changes !== 1) return;
  if (next === "capped") return;
  for (const userId of [claim.referrer_id, refereeId]) {
    move(tx, nowIso, { userId, balance: "credit", delta: REFERRAL_BONUS_CENTS, reason: "referral_bonus", ref: String(refereeId) });
  }
}

// If the order that earned a referral bonus is cancelled or refunded, the bonus is taken back (as far as it is still
// unspent; anything already spent is written to payment_issues for a person to look at).
function revokeReferralBonus(tx, nowIso, order) {
  const claim = tx.get("SELECT * FROM referral_claims WHERE qualifying_order_id = ? AND status = 'paid'", order.id);
  if (!claim) return;
  if (tx.run("UPDATE referral_claims SET status = 'revoked' WHERE referee_id = ? AND status = 'paid'", claim.referee_id).changes !== 1) return;
  for (const userId of [claim.referrer_id, claim.referee_id]) {
    const balance = tx.get("SELECT credit_cents AS v FROM users WHERE id = ?", userId).v;
    const take = Math.min(balance, REFERRAL_BONUS_CENTS);
    if (take > 0) move(tx, nowIso, { userId, balance: "credit", delta: -take, reason: "referral_bonus_revoked", ref: String(claim.referee_id) });
    if (take < REFERRAL_BONUS_CENTS) {
      tx.run("INSERT INTO payment_issues (event_id, reason, at) VALUES (?, ?, ?)", `referral:${claim.referee_id}`, `bonus already spent by user ${userId}`, nowIso);
    }
  }
}

// A trial counts only until it ends.
function effectivePlan(user, nowIso) {
  return user.plan === "pro" && (!user.trial_ends || user.trial_ends > nowIso) ? "pro" : "free";
}

module.exports = {
  REFERRAL_BONUS_CENTS, ORDER_HOLD_MS, FREE_PLAN_EVENTS, PRO_PLAN_EVENTS,
  REFERRAL_MIN_PAID_CENTS, TOPUP_HOLD_MS, REFUND_CLOSES_BEFORE_START_MS, MAX_PENDING_ORDERS,
  move, releaseOrder, expireStale, markPaid, grantReferralBonus, revokeReferralBonus, effectivePlan,
};
