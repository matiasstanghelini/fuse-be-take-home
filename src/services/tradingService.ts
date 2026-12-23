import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../db/database.js";
import {
  roundMoney,
  type PortfolioRepository,
  type TransactionRepository,
} from "../db/repositories.js";
import {
  AppError,
  IdempotencyConflictError,
  PriceOutOfRangeError,
  StockNotFoundError,
  VendorUnavailableError,
} from "../errors.js";
import type {
  BuyStockRequest,
  BuyStockResult,
  TransactionRecord,
} from "../types.js";
import type { IVendorClient } from "../vendor/vendorClient.js";

export interface TradingServiceOptions {
  db: DatabaseSync;
  vendorClient: IVendorClient;
  portfolioRepo: PortfolioRepository;
  transactionRepo: TransactionRepository;
  now?: () => Date;
}

export class TradingService {
  private readonly db: DatabaseSync;
  private readonly vendorClient: IVendorClient;
  private readonly portfolioRepo: PortfolioRepository;
  private readonly transactionRepo: TransactionRepository;
  private readonly now: () => Date;

  constructor(options: TradingServiceOptions) {
    this.db = options.db;
    this.vendorClient = options.vendorClient;
    this.portfolioRepo = options.portfolioRepo;
    this.transactionRepo = options.transactionRepo;
    this.now = options.now ?? (() => new Date());
  }

  async buyStock(request: BuyStockRequest): Promise<BuyStockResult> {
    const symbol = request.symbol.trim().toUpperCase();
    const userId = request.userId.trim();
    const price = request.price;
    const quantity = request.quantity;
    const idempotencyKey = request.idempotencyKey?.trim() || null;
    const fingerprint = buildFingerprint(userId, symbol, price, quantity);

    if (idempotencyKey) {
      const existing = this.transactionRepo.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          throw new IdempotencyConflictError(
            "Idempotency-Key was already used with different request parameters.",
          );
        }
        if (existing.record.status === "SUCCEEDED") {
          const holding = this.portfolioRepo.getHolding(userId, symbol);
          return {
            transaction: existing.record,
            holding: {
              symbol,
              quantity: holding?.quantity ?? quantity,
              averagePurchasePrice:
                holding?.averagePurchasePrice ??
                existing.record.executedPrice ??
                price,
            },
            idempotentReplay: true,
          };
        }
        throw reconstructStoredFailure(existing.record);
      }
    }

    const txId = crypto.randomUUID();
    const createdAt = this.now().toISOString();

    try {
      const vendorResult = await this.vendorClient.buyStock(
        symbol,
        price,
        quantity,
      );

      const executedPrice = extractExecutedPrice(vendorResult.data) ?? price;
      const totalAmount = roundMoney(executedPrice * quantity);
      const vendorReference = extractVendorReference(vendorResult.data);

      const record: TransactionRecord = {
        id: txId,
        userId,
        symbol,
        quantity,
        requestedPrice: price,
        executedPrice,
        totalAmount,
        status: "SUCCEEDED",
        failureCode: null,
        failureReason: null,
        idempotencyKey,
        vendorReference,
        createdAt,
      };

      const holding = withTransaction(this.db, () => {
        this.transactionRepo.insert(record, fingerprint);
        return this.portfolioRepo.upsertPurchase(
          userId,
          symbol,
          quantity,
          executedPrice,
          createdAt,
        );
      });

      return {
        transaction: record,
        holding: {
          symbol: holding.symbol,
          quantity: holding.quantity,
          averagePurchasePrice: holding.averagePurchasePrice,
        },
        idempotentReplay: false,
      };
    } catch (error) {
      const failureCode =
        error instanceof AppError ? error.code : "UNEXPECTED_ERROR";
      const failureReason =
        error instanceof Error ? error.message : String(error);

      const failedRecord: TransactionRecord = {
        id: txId,
        userId,
        symbol,
        quantity,
        requestedPrice: price,
        executedPrice: null,
        totalAmount: null,
        status: "FAILED",
        failureCode,
        failureReason,
        idempotencyKey,
        vendorReference: null,
        createdAt,
      };

      this.transactionRepo.insert(failedRecord, fingerprint);
      throw error;
    }
  }
}

function buildFingerprint(
  userId: string,
  symbol: string,
  price: number,
  quantity: number,
): string {
  return `${userId}|${symbol}|${price}|${quantity}`;
}

function extractExecutedPrice(data?: Record<string, unknown>): number | null {
  if (!data) return null;
  const nested =
    typeof data.data === "object" && data.data !== null
      ? (data.data as Record<string, unknown>)
      : data;
  const raw = nested.price ?? nested.executedPrice;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return null;
}

function extractVendorReference(data?: Record<string, unknown>): string | null {
  if (!data) return null;
  const nested =
    typeof data.data === "object" && data.data !== null
      ? (data.data as Record<string, unknown>)
      : data;
  const ref = nested.orderId ?? nested.transactionId ?? nested.id;
  return typeof ref === "string" && ref.length > 0 ? ref : null;
}

function reconstructStoredFailure(record: TransactionRecord): AppError {
  const reason = record.failureReason ?? "Previous purchase attempt failed.";
  switch (record.failureCode) {
    case "PRICE_OUT_OF_RANGE":
      return new PriceOutOfRangeError(reason, {
        symbol: record.symbol,
        requestedPrice: record.requestedPrice,
        transactionId: record.id,
      });
    case "STOCK_NOT_FOUND":
      return new StockNotFoundError(record.symbol);
    case "VENDOR_UNAVAILABLE":
      return new VendorUnavailableError(reason, { transactionId: record.id });
    default:
      return new AppError(
        reason,
        502,
        record.failureCode ?? "TRANSACTION_FAILED",
        { transactionId: record.id },
      );
  }
}
