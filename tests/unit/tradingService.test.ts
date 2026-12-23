import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "../../src/db/database.js";
import {
  PortfolioRepository,
  TransactionRepository,
} from "../../src/db/repositories.js";
import {
  IdempotencyConflictError,
  PriceOutOfRangeError,
} from "../../src/errors.js";
import { TradingService } from "../../src/services/tradingService.js";
import type { IVendorClient } from "../../src/vendor/vendorClient.js";

describe("TradingService", () => {
  it("records successful purchases and computes weighted average cost basis", async () => {
    const db = createDatabase(":memory:");
    const portfolioRepo = new PortfolioRepository(db);
    const transactionRepo = new TransactionRepository(db);

    const vendorClient: IVendorClient = {
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn(),
      buyStock: vi.fn().mockResolvedValue({ status: 200, message: "Order filled" }),
    };

    const service = new TradingService({
      db,
      vendorClient,
      portfolioRepo,
      transactionRepo,
    });

    const buy1 = await service.buyStock({
      userId: "user-1",
      symbol: "nvda",
      price: 100,
      quantity: 2,
    });
    expect(buy1.transaction.status).toBe("SUCCEEDED");
    expect(buy1.holding).toEqual({
      symbol: "NVDA",
      quantity: 2,
      averagePurchasePrice: 100,
    });

    const buy2 = await service.buyStock({
      userId: "user-1",
      symbol: "NVDA",
      price: 130,
      quantity: 1,
    });
    expect(buy2.holding.quantity).toBe(3);
    expect(buy2.holding.averagePurchasePrice).toBe(110);

    db.close();
  });

  it("persists failed transactions without modifying portfolio", async () => {
    const db = createDatabase(":memory:");
    const portfolioRepo = new PortfolioRepository(db);
    const transactionRepo = new TransactionRepository(db);

    const vendorClient: IVendorClient = {
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn(),
      buyStock: vi
        .fn()
        .mockRejectedValue(
          new PriceOutOfRangeError("Price deviates more than 2%"),
        ),
    };

    const service = new TradingService({
      db,
      vendorClient,
      portfolioRepo,
      transactionRepo,
      now: () => new Date("2026-12-23T12:00:00.000Z"),
    });

    await expect(
      service.buyStock({
        userId: "user-2",
        symbol: "AAPL",
        price: 50,
        quantity: 5,
      }),
    ).rejects.toBeInstanceOf(PriceOutOfRangeError);

    expect(portfolioRepo.getByUserId("user-2")).toHaveLength(0);

    const txs = transactionRepo.findByDateRange(
      "2026-12-23T00:00:00.000Z",
      "2026-12-24T00:00:00.000Z",
    );
    expect(txs).toHaveLength(1);
    expect(txs[0]?.status).toBe("FAILED");
    expect(txs[0]?.failureCode).toBe("PRICE_OUT_OF_RANGE");

    db.close();
  });

  it("supports idempotency replay and detects conflicting parameters", async () => {
    const db = createDatabase(":memory:");
    const portfolioRepo = new PortfolioRepository(db);
    const transactionRepo = new TransactionRepository(db);

    const vendorClient: IVendorClient = {
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn(),
      buyStock: vi.fn().mockResolvedValue({ status: 200 }),
    };

    const service = new TradingService({
      db,
      vendorClient,
      portfolioRepo,
      transactionRepo,
    });

    const first = await service.buyStock({
      userId: "user-3",
      symbol: "TSLA",
      price: 250,
      quantity: 2,
      idempotencyKey: "idem-123",
    });
    expect(first.idempotentReplay).toBe(false);

    const replay = await service.buyStock({
      userId: "user-3",
      symbol: "TSLA",
      price: 250,
      quantity: 2,
      idempotencyKey: "idem-123",
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.transaction.id).toBe(first.transaction.id);
    expect(vendorClient.buyStock).toHaveBeenCalledTimes(1);

    await expect(
      service.buyStock({
        userId: "user-3",
        symbol: "TSLA",
        price: 250,
        quantity: 99,
        idempotencyKey: "idem-123",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    db.close();
  });
});
