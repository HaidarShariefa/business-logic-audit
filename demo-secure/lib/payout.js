// Stand-in for a bank or wallet payout. Money leaves the company here.
// idempotencyKey is passed to the provider so a retried call can never pay twice.
async function send(userId, amount, idempotencyKey) {
  console.log(`PAYOUT of ${amount} to user ${userId} (key ${idempotencyKey})`);
}

module.exports = { send };
