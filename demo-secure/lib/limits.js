"use strict";

// Fixed-window counter per key (here: per logged-in user). In memory, per process: fine for a demo,
// use a shared store behind several instances.
function createRateLimiter({ max, windowMs, maxKeys = 10000, keyOf }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = String(keyOf(req));
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (hits.size >= maxKeys) {
        for (const [k, e] of hits) if (e.resetAt <= now) hits.delete(k); // drop only finished windows
        if (hits.size >= maxKeys) return res.status(429).json({ error: "too many requests" }); // still full: refuse new keys
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) return res.status(429).json({ error: "too many requests" });
    next();
  };
}

module.exports = { createRateLimiter };
