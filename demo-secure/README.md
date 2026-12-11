# Demo ticket shop (secure version)

The same fake ticket shop as [../demo](../demo), with every business-logic bug fixed. Use it to check that the audit prompt does not cry wolf: a good audit should report mostly SAFE here and should **not invent problems**. It will still list a few honest Low items and "needs manual check" items, because some rules cannot be seen from the code. See EXPECTED_RESULTS.md after you have run the audit.

Fake data only. Do not deploy this as it is.

## What changed, bug by bug

| Vulnerable demo | This version |
|---|---|
| Price, `isVip` and quantity taken from the request | The client sends only the event, the quantity and a coupon code. The server looks up the price, validates the quantity (1 to 10), and computes every amount in **whole cents** |
| Negative quantity or amount creates credit | Validation at the edge plus `CHECK` constraints in the database (no negative balance, stock, total or refund above the payment) |
| Coupons: no expiry, no per-person limit, racy cap | One conditional `UPDATE` checks the cap and the expiry and counts the use. A primary key allows one use per person. A cancelled order gives the use back |
| Referral: self-claim, unlimited, paid at once | One claim per person (primary key), never yourself, new customers only, a verified phone (one account per number), bonus paid after the first order of at least 10.00 is **paid**, once, **taken back** if that order is cancelled or refunded, capped per referrer |
| Trial restarts every time | One conditional `UPDATE ... WHERE trial_used = 0`, a verified phone is required, and the trial really ends |
| Stock and balance changes: read, check, write | One transaction per decision with conditional updates (`stock >= ?`, `balance + ? >= 0`). Ten requests for five tickets sell five |
| Withdraw: pay out first, write a stale balance | Debit first (atomic), then pay out. Only a payout the provider clearly refused is put back; a timeout stays pending until an admin settles it. Idempotency key. Only money the user paid in (cash balance) can be withdrawn, never store credit, and card top-ups are held for 72 hours |
| Order status set by the client; success page marks paid | No status route. The success page only shows the state. An order becomes paid by our own credit payment or the signed webhook, nothing else |
| Cancel and refund: any state, any amount, repeatable | Cancel follows an explicit set of allowed states. A paid order is refunded what it paid, once, as store credit, until 24 hours before the event. Support refunds are admin only, capped at the amount paid, recorded with who and why. A card refund is never paid on top of a credit refund |
| Webhook: replay, amounts never compared, crash on odd header | Signature on the raw bytes with a strict hex check, a 5-minute time window, test and live events kept apart, each event id applied once (primary key), amount, currency and order compared, mismatches go to a review table instead of being applied. Refunds, chargebacks and reversed top-ups are handled |
| SMS to anyone, no limit | Login required, only the countries we serve, limits per user, per phone number and per day, counted in the database in the same step as the send. Codes expire and allow 5 guesses |
| Per-person ticket and plan limits only in the browser | Enforced on the server, across all of a person's orders, in the same step that creates the order or event |
| Profile accepts `plan` | Only `email` is accepted |
| Demo rows in the schema (a gift card, a 100% coupon, an admin) | They live in `seed.sql`, loaded only with `DEMO_SEED=1` outside production. Event dates exist, so sales stop at the start |
| Unpaid orders hold tickets without limit | A person can hold 5 unpaid orders at once, and they expire after 15 minutes |
| No ledger, float money, no constraints | Integer cents, an append-only ledger (triggers block edits), `CHECK` constraints, and a test that balances always equal the ledger |
| Handlers crash on odd input | Async errors are caught, odd bodies get a clean 400 |

The stand-in login is now a signed token, not a typed user id, because the money rules depend on knowing who is asking. Real authentication is the subject of [auth-access-audit](https://github.com/HaidarShariefa/auth-access-audit).

Business decisions made in this version (the audit should ask you about them, not guess): wallet credit from refunds, gifts and referrals is **store credit that can only be spent**; only top-ups can be cashed out, after a 72-hour hold; a paid order can be cancelled for a full store-credit refund until 24 hours before the event; unpaid orders hold tickets for 15 minutes; the referral bonus is 10.00 for each side.

## Run the tests

```bash
npm ci --ignore-scripts
npm test
```

`DEMO_SEED=1 SESSION_SECRET=... WEBHOOK_SECRET=... node server.js` starts it with the demo rows for a local look (the secrets must be 32 or more characters). Needs Node 22.13 or newer (it uses the built-in `node:sqlite`, which prints an experimental warning). The tests use a real database that waits 5 ms on every call, so parallel requests really overlap, and they check what the database holds afterwards: coupons used, stock left, balances against the ledger.
