import type { DatabaseSync } from "node:sqlite";
import type { Stock, TransactionRecord, TransactionStatus } from "../types.js";
import { withTransaction } from "./database.js";

interface StockCacheRow {
  symbol: string;
  name: string;
  price: number;
  change: number;
  sector: string;
  last_updated: string;
  synced_at: string;
}

interface HoldingRow {
  user_id: string;
  symbol: string;
  quantity: number;
  average_purchase_price: number;
  total_cost_basis: number;
  updated_at: string;
}

interface TransactionRow {
  id: string;
  user_id: string;
  symbol: string;
  quantity: number;
  requested_price: number;
  executed_price: number | null;
  total_amount: number | null;
  status: TransactionStatus;
  failure_code: string | null;
  failure_reason: string | null;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  vendor_reference: string | null;
  created_at: string;
}

interface DailyReportRow {
  report_date: string;
  status: string;
  total_transactions: number;
  succeeded_count: number;
  failed_count: number;
  recipient: string;
  output_path: string | null;
  sent_at: string;
}

export interface StoredHolding {
  userId: string;
  symbol: string;
  quantity: number;
  averagePurchasePrice: number;
  totalCostBasis: number;
  updatedAt: string;
}

export interface StoredTransactionWithFingerprint {
  record: TransactionRecord;
  requestFingerprint: string | null;
}

export class StockCacheRepository {
  constructor(private readonly db: DatabaseSync) {}

  replaceAll(stocks: Stock[], syncedAt: string): void {
    withTransaction(this.db, () => {
      this.db.exec("DELETE FROM stocks_cache");
      const stmt = this.db.prepare(`
        INSERT INTO stocks_cache (symbol, name, price, change, sector, last_updated, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const stock of stocks) {
        stmt.run(
          stock.symbol,
          stock.name,
          stock.price,
          stock.change,
          stock.sector,
          stock.lastUpdated,
          syncedAt,
        );
      }
    });
  }

  getAll(): { stocks: Stock[]; syncedAt: string | null } {
    const rows = this.db
      .prepare("SELECT * FROM stocks_cache ORDER BY symbol ASC")
      .all() as unknown as StockCacheRow[];

    const syncedAt = rows[0]?.synced_at ?? null;
    const stocks: Stock[] = rows.map((row) => ({
      symbol: row.symbol,
      name: row.name,
      price: row.price,
      change: row.change,
      sector: row.sector,
      lastUpdated: row.last_updated,
    }));

    return { stocks, syncedAt };
  }

  getBySymbol(symbol: string): { stock: Stock; syncedAt: string } | null {
    const row = this.db
      .prepare("SELECT * FROM stocks_cache WHERE symbol = ?")
      .get(symbol.toUpperCase()) as unknown as StockCacheRow | undefined;

    if (!row) return null;
    return {
      stock: {
        symbol: row.symbol,
        name: row.name,
        price: row.price,
        change: row.change,
        sector: row.sector,
        lastUpdated: row.last_updated,
      },
      syncedAt: row.synced_at,
    };
  }
}

export class PortfolioRepository {
  constructor(private readonly db: DatabaseSync) {}

  getByUserId(userId: string): StoredHolding[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM portfolio_holdings WHERE user_id = ? ORDER BY symbol ASC",
      )
      .all(userId) as unknown as HoldingRow[];

    return rows.map((row) => ({
      userId: row.user_id,
      symbol: row.symbol,
      quantity: row.quantity,
      averagePurchasePrice: row.average_purchase_price,
      totalCostBasis: row.total_cost_basis,
      updatedAt: row.updated_at,
    }));
  }

  getHolding(userId: string, symbol: string): StoredHolding | null {
    const row = this.db
      .prepare(
        "SELECT * FROM portfolio_holdings WHERE user_id = ? AND symbol = ?",
      )
      .get(userId, symbol) as unknown as HoldingRow | undefined;

    if (!row) return null;
    return {
      userId: row.user_id,
      symbol: row.symbol,
      quantity: row.quantity,
      averagePurchasePrice: row.average_purchase_price,
      totalCostBasis: row.total_cost_basis,
      updatedAt: row.updated_at,
    };
  }

  upsertPurchase(
    userId: string,
    symbol: string,
    addedQuantity: number,
    executedPrice: number,
    updatedAt: string,
  ): StoredHolding {
    const existing = this.getHolding(userId, symbol);
    const addedCost = roundMoney(addedQuantity * executedPrice);

    if (!existing) {
      const avgPrice = roundMoney(executedPrice);
      this.db
        .prepare(`
          INSERT INTO portfolio_holdings (
            user_id, symbol, quantity, average_purchase_price, total_cost_basis, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(userId, symbol, addedQuantity, avgPrice, addedCost, updatedAt);

      return {
        userId,
        symbol,
        quantity: addedQuantity,
        averagePurchasePrice: avgPrice,
        totalCostBasis: addedCost,
        updatedAt,
      };
    }

    const newQuantity = existing.quantity + addedQuantity;
    const newTotalCost = roundMoney(existing.totalCostBasis + addedCost);
    const newAvgPrice = roundMoney(newTotalCost / newQuantity);

    this.db
      .prepare(`
        UPDATE portfolio_holdings
        SET quantity = ?, average_purchase_price = ?, total_cost_basis = ?, updated_at = ?
        WHERE user_id = ? AND symbol = ?
      `)
      .run(newQuantity, newAvgPrice, newTotalCost, updatedAt, userId, symbol);

    return {
      userId,
      symbol,
      quantity: newQuantity,
      averagePurchasePrice: newAvgPrice,
      totalCostBasis: newTotalCost,
      updatedAt,
    };
  }
}

export class TransactionRepository {
  constructor(private readonly db: DatabaseSync) {}

  insert(record: TransactionRecord, requestFingerprint: string | null): void {
    this.db
      .prepare(`
        INSERT INTO transactions (
          id, user_id, symbol, quantity, requested_price, executed_price, total_amount,
          status, failure_code, failure_reason, idempotency_key, request_fingerprint,
          vendor_reference, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.userId,
        record.symbol,
        record.quantity,
        record.requestedPrice,
        record.executedPrice,
        record.totalAmount,
        record.status,
        record.failureCode,
        record.failureReason,
        record.idempotencyKey,
        requestFingerprint,
        record.vendorReference,
        record.createdAt,
      );
  }

  findByIdempotencyKey(key: string): StoredTransactionWithFingerprint | null {
    const row = this.db
      .prepare("SELECT * FROM transactions WHERE idempotency_key = ?")
      .get(key) as unknown as TransactionRow | undefined;

    if (!row) return null;
    return {
      record: mapTransactionRow(row),
      requestFingerprint: row.request_fingerprint,
    };
  }

  findByDateRange(startIso: string, endIso: string): TransactionRecord[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM transactions
        WHERE created_at >= ? AND created_at < ?
        ORDER BY created_at ASC
      `)
      .all(startIso, endIso) as unknown as TransactionRow[];

    return rows.map(mapTransactionRow);
  }
}

export class DailyReportRepository {
  constructor(private readonly db: DatabaseSync) {}

  findByDate(reportDate: string): DailyReportRow | null {
    const row = this.db
      .prepare("SELECT * FROM daily_reports WHERE report_date = ?")
      .get(reportDate) as unknown as DailyReportRow | undefined;

    return row ?? null;
  }

  upsert(entry: {
    reportDate: string;
    status: string;
    totalTransactions: number;
    succeededCount: number;
    failedCount: number;
    recipient: string;
    outputPath: string | null;
    sentAt: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO daily_reports (
          report_date, status, total_transactions, succeeded_count, failed_count,
          recipient, output_path, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(report_date) DO UPDATE SET
          status = excluded.status,
          total_transactions = excluded.total_transactions,
          succeeded_count = excluded.succeeded_count,
          failed_count = excluded.failed_count,
          recipient = excluded.recipient,
          output_path = excluded.output_path,
          sent_at = excluded.sent_at
      `)
      .run(
        entry.reportDate,
        entry.status,
        entry.totalTransactions,
        entry.succeededCount,
        entry.failedCount,
        entry.recipient,
        entry.outputPath,
        entry.sentAt,
      );
  }
}

function mapTransactionRow(row: TransactionRow): TransactionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    symbol: row.symbol,
    quantity: row.quantity,
    requestedPrice: row.requested_price,
    executedPrice: row.executed_price,
    totalAmount: row.total_amount,
    status: row.status,
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    idempotencyKey: row.idempotency_key,
    vendorReference: row.vendor_reference,
    createdAt: row.created_at,
  };
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}
