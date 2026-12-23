import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function createDatabase(databasePath: string): DatabaseSync {
  if (databasePath !== ":memory:") {
    const dir = path.dirname(path.resolve(databasePath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  runMigrations(db);
  return db;
}

export function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stocks_cache (
      symbol TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL NOT NULL,
      change REAL NOT NULL DEFAULT 0,
      sector TEXT NOT NULL DEFAULT '',
      last_updated TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS portfolio_holdings (
      user_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      average_purchase_price REAL NOT NULL,
      total_cost_basis REAL NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, symbol)
    );

    CREATE INDEX IF NOT EXISTS idx_portfolio_user
      ON portfolio_holdings(user_id);

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      requested_price REAL NOT NULL,
      executed_price REAL,
      total_amount REAL,
      status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
      failure_code TEXT,
      failure_reason TEXT,
      idempotency_key TEXT UNIQUE,
      request_fingerprint TEXT,
      vendor_reference TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_created_at
      ON transactions(created_at);

    CREATE INDEX IF NOT EXISTS idx_transactions_user_created
      ON transactions(user_id, created_at);

    CREATE TABLE IF NOT EXISTS daily_reports (
      report_date TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      total_transactions INTEGER NOT NULL,
      succeeded_count INTEGER NOT NULL,
      failed_count INTEGER NOT NULL,
      recipient TEXT NOT NULL,
      output_path TEXT,
      sent_at TEXT NOT NULL
    );
  `);
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
