"use strict";
const { createApp } = require("./app");
const { createDb } = require("./db");
const sms = require("./lib/sms");
const payout = require("./lib/payout");

function secret(name) {
  const value = process.env[name];
  if (!value || value.length < 32) throw new Error(`${name} must be set to at least 32 characters`);
  return value;
}

// Demo rows (a test gift card, a 100% coupon, an admin) are loaded only when DEMO_SEED=1 and never in production.
const seed = process.env.DEMO_SEED === "1" && process.env.NODE_ENV !== "production";
const db = createDb({ file: process.env.DB_FILE || "tickets.db", latencyMs: 0, seed });
const app = createApp({
  db, sms, payout,
  config: { sessionSecret: secret("SESSION_SECRET"), webhookSecret: secret("WEBHOOK_SECRET") },
});
app.listen(Number(process.env.PORT) || 3000);
