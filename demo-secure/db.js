"use strict";
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");

// Stand-in for a networked database (SQLite so the demo needs nothing installed). Every call takes a few
// milliseconds, so other requests really do run in between, exactly as with Postgres or MySQL.
//
// transaction(fn) runs `fn` as ONE all-or-nothing step: every read and write inside it happens with no other
// request in between, and any error undoes all of it. With Postgres this is BEGIN ... COMMIT with conditional
// UPDATEs and row locks (SELECT ... FOR UPDATE). `fn` must not await anything.
function createDb({ file = ":memory:", latencyMs = 5, seed = false } = {}) {
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  if (seed) sqlite.exec(fs.readFileSync(path.join(__dirname, "seed.sql"), "utf8")); // demo rows, never in production
  const wait = () => new Promise((resolve) => setTimeout(resolve, latencyMs));

  const direct = {
    get: (sql, ...params) => sqlite.prepare(sql).get(...params),
    all: (sql, ...params) => sqlite.prepare(sql).all(...params),
    run: (sql, ...params) => sqlite.prepare(sql).run(...params),
  };

  return {
    get: async (sql, ...params) => { await wait(); return direct.get(sql, ...params); },
    all: async (sql, ...params) => { await wait(); return direct.all(sql, ...params); },
    run: async (sql, ...params) => { await wait(); return direct.run(sql, ...params); },
    transaction: async (fn) => {
      await wait();
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(direct);
        if (result && typeof result.then === "function") throw new Error("transaction callbacks must be synchronous");
        sqlite.exec("COMMIT");
        return result;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    direct, // for tests and setup scripts
  };
}

module.exports = { createDb };
