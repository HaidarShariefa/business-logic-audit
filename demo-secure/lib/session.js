"use strict";
const crypto = require("node:crypto");

// Stand-in for real login (see auth-access-audit): a signed token "<userId>.<hmac>". The server decides who
// you are from the signature, never from a value you typed. Role and plan are read from the database on every request.
const sign = (userId, secret) => `${userId}.${crypto.createHmac("sha256", secret).update(String(userId)).digest("hex")}`;

function verify(token, secret) {
  const match = /^([0-9]{1,9})\.([0-9a-f]{64})$/.exec(token || "");
  if (!match) return null;
  const expected = crypto.createHmac("sha256", secret).update(match[1]).digest();
  const given = Buffer.from(match[2], "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? Number(match[1]) : null;
}

module.exports = { sign, verify };
