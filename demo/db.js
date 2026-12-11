const { DatabaseSync } = require("node:sqlite");
const fs = require("fs");
const path = require("path");

const sqlite = new DatabaseSync(process.env.DB_FILE || "tickets.db");
sqlite.exec(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));

// A thin async wrapper so the code behaves like a networked database: every call takes a
// few milliseconds, and other requests run in between.
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

module.exports = {
  get: async (sql, ...params) => { await tick(); return sqlite.prepare(sql).get(...params); },
  all: async (sql, ...params) => { await tick(); return sqlite.prepare(sql).all(...params); },
  run: async (sql, ...params) => { await tick(); return sqlite.prepare(sql).run(...params); },
};
