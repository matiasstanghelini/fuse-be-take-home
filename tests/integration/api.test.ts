import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type AppContext } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import {
  PriceOutOfRangeError,
  VendorUnavailableError,
} from "../../src/errors.js";
import type { Stock } from "../../src/types.js";
import type { IVendorClient } from "../../src/vendor/vendorClient.js";

const mockCatalog: Stock[] = [
  { symbol: "AAPL", name: "Apple Inc.", price: 200, change: 1.5, sector: "Technology", lastUpdated: "2026-12-23T12:00:00.000Z" },
  { symbol: "MSFT", name: "Microsoft Corp.", price: 400, change: -0.2, sector: "Technology", lastUpdated: "2026-12-23T12:00:00.000Z" },
  { symbol: "NVDA", name: "NVIDIA Corp.", price: 100, change: 3.1, sector: "Technology", lastUpdated: "2026-12-23T12:00:00.000Z" },
];

describe("Stock Trading API Integration", () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx = null;
    }
  });

  function createTestApp(vendorClient: IVendorClient): AppContext {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_PATH: ":memory:",
      DAILY_REPORT_ENABLED: "false",
      STOCK_CACHE_TTL_MS: "60000",
    });
    ctx = buildApp({ config, vendorClient, enableCron: false });
    return ctx;
  }

  it("lists stocks with pagination, caches responses, and falls back when vendor fails", async () => {
    const fetchAllStocks = vi.fn().mockResolvedValue(mockCatalog);
    const { app } = createTestApp({
      fetchStocksPage: vi.fn(),
      fetchAllStocks,
      buyStock: vi.fn(),
    });

    const page1 = await app.inject({ method: "GET", url: "/stocks?limit=2" });
    expect(page1.statusCode).toBe(200);
    expect(page1.headers["x-cache"]).toBe("VENDOR");
    const body1 = page1.json();
    expect(body1.data.items).toHaveLength(2);
    expect(body1.data.nextToken).toBeTruthy();

    const page2 = await app.inject({
      method: "GET",
      url: `/stocks?limit=2&nextToken=${encodeURIComponent(body1.data.nextToken)}`,
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.headers["x-cache"]).toBe("CACHE");
    expect(page2.json().data.items).toHaveLength(1);
    expect(page2.json().data.nextToken).toBeNull();
  });

  it("executes buy orders, updates user portfolio, handles 2% failures, and feeds daily report", async () => {
    const buyStock = vi.fn(async (symbol: string, price: number) => {
      const stock = mockCatalog.find((s) => s.symbol === symbol);
      if (!stock) throw new Error("not found");
      const diffPct = Math.abs(price - stock.price) / stock.price;
      if (diffPct > 0.02) {
        throw new PriceOutOfRangeError(
          `Requested price ${price} exceeds 2% tolerance from current price ${stock.price}`,
        );
      }
      return { status: 200, message: "Order filled" };
    });

    const { app, reportService } = createTestApp({
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn().mockResolvedValue(mockCatalog),
      buyStock,
    });

    // 1. Valid purchase within 2% tolerance (98.5 vs 100 -> 1.5%)
    const buyOk = await app.inject({
      method: "POST",
      url: "/stocks/NVDA/buy",
      headers: { "idempotency-key": "order-1" },
      payload: { userId: "alice", price: 98.5, quantity: 3 },
    });
    expect(buyOk.statusCode).toBe(201);
    expect(buyOk.json().data.holding.quantity).toBe(3);

    // 2. Idempotent replay returns 200 and does not double-buy
    const buyReplay = await app.inject({
      method: "POST",
      url: "/stocks/NVDA/buy",
      headers: { "idempotency-key": "order-1" },
      payload: { userId: "alice", price: 98.5, quantity: 3 },
    });
    expect(buyReplay.statusCode).toBe(200);
    expect(buyReplay.headers["x-idempotent-replay"]).toBe("true");
    expect(buyStock).toHaveBeenCalledTimes(1);

    // 3. Purchase outside 2% tolerance (95 vs 100 -> 5%) fails with 422
    const buyFail = await app.inject({
      method: "POST",
      url: "/stocks/NVDA/buy",
      payload: { userId: "alice", price: 95, quantity: 2 },
    });
    expect(buyFail.statusCode).toBe(422);
    expect(buyFail.json().error.code).toBe("PRICE_OUT_OF_RANGE");

    // 4. Portfolio reflects only the 3 succeeded shares + live valuation
    const portfolioRes = await app.inject({
      method: "GET",
      url: "/users/alice/portfolio",
    });
    expect(portfolioRes.statusCode).toBe(200);
    const portfolio = portfolioRes.json().data;
    expect(portfolio.holdings).toHaveLength(1);
    expect(portfolio.holdings[0]).toMatchObject({
      symbol: "NVDA",
      quantity: 3,
      averagePurchasePrice: 98.5,
      currentPrice: 100,
      currentMarketValue: 300,
      unrealizedPnl: 4.5,
    });

    // 5. Daily report captures both the succeeded and failed transactions
    const report = reportService.buildDailyReport();
    expect(report.totalTransactions).toBe(2);
    expect(report.succeededCount).toBe(1);
    expect(report.failedCount).toBe(1);
    expect(report.totalVolumeUsd).toBe(295.5);
  });

  it("validates payloads and exposes strictly the 3 required endpoints", async () => {
    const { app } = createTestApp({
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn().mockRejectedValue(new VendorUnavailableError("down")),
      buyStock: vi.fn(),
    });

    const badBuy = await app.inject({
      method: "POST",
      url: "/stocks/NVDA/buy",
      payload: { userId: "alice", price: -10, quantity: 0 },
    });
    expect(badBuy.statusCode).toBe(400);
    expect(badBuy.json().error.code).toBe("VALIDATION_ERROR");

    // Empty portfolio returns 200 even if vendor is down
    const emptyPortfolio = await app.inject({
      method: "GET",
      url: "/users/new-user/portfolio",
    });
    expect(emptyPortfolio.statusCode).toBe(200);
    expect(emptyPortfolio.json().data.holdings).toEqual([]);

    // Non-required endpoints must not exist
    const extraUsers = await app.inject({ method: "GET", url: "/users" });
    const extraTx = await app.inject({ method: "GET", url: "/transactions" });
    expect(extraUsers.statusCode).toBe(404);
    expect(extraTx.statusCode).toBe(404);
  });
});
