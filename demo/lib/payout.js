// Stand-in for a bank or wallet payout. Money leaves the company here.
async function send(userId, amount) {
  console.log(`PAYOUT of ${amount} to user ${userId}`);
}

module.exports = { send };
