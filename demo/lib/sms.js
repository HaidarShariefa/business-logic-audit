// Stand-in for a paid SMS provider. Every message costs real money.
async function send(phone, text) {
  console.log(`SMS to ${phone}: ${text}`);
}

module.exports = { send };
