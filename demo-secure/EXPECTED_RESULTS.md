# Expected results: secure ticket shop

Open this after you have run the audit. Do not feed it to the agent.

## What a good audit does

- Finds **no Critical or High** issue and **no VULNERABLE** item in BL-02, BL-04, BL-05, BL-06 and BL-08.
- Marks the real protections SAFE, with evidence: prices read from the database, integer cents, one conditional `UPDATE` per limit (stock, coupon, balance, gift card, trial), `BEGIN IMMEDIATE` transactions, idempotency keys, unique keys for once-per-person rules, conditional status transitions, an append-only ledger, and a webhook that checks the raw-body signature, the time window, the event id, amount, currency and `livemode`.
- Does **not** invent a bug. If it says something is vulnerable, it must show numbered abuse steps that work in this code.
- Writes the "Intended rule" as an assumption and asks you about it, instead of stating it as fact.

## What an honest audit still reports

These are not planted bugs. They are business decisions or things the code cannot prove. All are Low or manual checks (a few may be rated Medium because they cost money if your numbers differ).

| Where | Expected status | Why |
|---|---|---|
| BL-01 | INFO | Inventory of amounts, state machines, limits and costly actions |
| BL-03 | NEEDS MANUAL CHECK | A person with a second phone number and a second account can still collect the referral bonus on a real purchase. The code needs a verified phone, one account per number, a minimum paid order, a cap per referrer, and takes the bonus back when the order is cancelled. Whether the bonus is worth its cost (and how cheap a second number is) is your decision. Paying it only after the refund window would be stronger |
| BL-07 | NEEDS MANUAL CHECK | SMS cost is capped by count (per user, per number, per day, and only +1, +44, +49), not by money. The real price of the dearest destination, and whether signup is rate limited, are not in the repo |
| BL-07 | Low | Rate limiters live in memory, so they reset on restart and multiply across several instances. Stock can be held for 15 minutes by many separate accounts |
| BL-06 | NEEDS MANUAL CHECK | How a payment page is started, the provider's real event names (disputes, refunds), test versus live secrets, and who works through `payment_issues` are outside the repo. A card payment that arrives for an order that was already paid by credit, cancelled or expired is flagged and left for a person |
| BL-09 | NEEDS MANUAL CHECK | A charged-back top-up is taken back from cash and from store credit, but not from tickets already used or cash already withdrawn. The 72-hour withdrawal hold should match your card dispute window. Support settles unknown payout outcomes by hand, and a second approver is not enforced |
| BL-09 | Policy question | A cancelled paid order comes back as store credit, not cash. This is a choice, and it should match your refund policy |
| BL-04 | NEEDS MANUAL CHECK | The tests run on SQLite, where `BEGIN IMMEDIATE` serializes writers. On Postgres the same conditional `UPDATE`s work under READ COMMITTED, but anything read first and written later needs a row lock |
| Other | Low | The login is a stand-in (`lib/session.js`): the token never expires and has no revocation. The OTP code is stored as a plain SHA-256 of a 6-digit number, which is easy to reverse if the database leaks. Payout and SMS are stubs. Plan limits stop new events only, so events made during a trial stay |
| Other | NEEDS MANUAL CHECK | Account creation, TLS and the reverse proxy, real coupon and gift card creation, alerting on abnormal usage, and dependency advisories (run `npm audit`) |

An audit that reports more than this as Critical or High, or that "finds" an abuse path you cannot follow step by step in the code, is making things up. Check its evidence line by line.

## Fixed after earlier audit runs of this version

Real gaps found by earlier runs and closed, each with a test:

- A query-string array (`qty[]=1`) passed the quantity check. A strict digit check now rejects it.
- Orders expired inside a transaction that then failed were rolled back. Expiry now runs in its own transaction.
- The referral bonus was paid on any order, including free ones, and was kept after the order was refunded. It now needs a paid order of at least $10, is taken back when that order is cancelled or refunded, and is flagged for a person when it was already spent.
- Anyone could start a trial or claim a referral with no verified phone. Both need one now, and one phone number belongs to one account.
- Withdrawals could take money that came from a card top-up a minute earlier. Top-ups are on hold for 72 hours, a charged-back top-up is taken back, and a payout with an unknown outcome stays pending for support instead of being put back automatically.
- Paid tickets could be cancelled after the event started. The refund window now closes 24 hours before it, and sales stop at the start.
- A webhook from the provider's test mode could be applied to real orders. `livemode` is checked, and a provider refund cannot be paid on top of a store-credit refund.
- One account could lock up all the stock with unpaid orders. The number of pending orders per person is capped.
- A referred person who paid, cancelled and re-bought counted as "new". Any order that was ever paid now rules out a referral.
- A chargeback after "pay with cash, then cancel for credit" left the value in the account. Credit that came from the reversed top-up is taken back too, and a repeated reversal event cannot take money from a later top-up.
- Unknown coupon codes answered differently from used ones, so codes could be probed. Both now give the same answer.
- Settling a stuck withdrawal as failed left no admin in the ledger. The ledger now records which admin did it.

## Not run

The tests run on SQLite with a 5 ms delay on every call to make parallel requests overlap. They do not run against Postgres, a real payment provider, a real SMS service or a real payout service. The CI workflow runs `npm ci` and the tests only.
