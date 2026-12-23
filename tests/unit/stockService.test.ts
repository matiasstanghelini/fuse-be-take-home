import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "../../src/db/database.js";
import { StockCacheRepository } from "../../src/db/repositories.js";
import { VendorUnavailableError } from "../../src/errors.js";
import { StockService } from "../../src/services/stockService.js";
import type { Stock } from "../../src/types.js";
import type { IVendorClient } from "../../src/vendor/vendorClient.js";

const sampleStocks: Stock[] = [
  { symbol: "AAPL", name: "Apple Inc.", price: 210, change: 1.2, sector: "Tech", lastUpdated: "2026-12-23T10:00:00.000Z" },
  { symbol: "MSFT", name: "Microsoft Corp.", price: 420, change: -0.5, sector: "Tech", lastUpdated: "2026-12-23T10:00:00.000Z" },
  { symbol: "NVDA", name: "NVIDIA Corp.", price: 130, change: 2.1, sector: "Tech", lastUpdated: "2026-12-23T10:00:00.000Z" },
];

describe("StockService", () => {
  it("serves from cache within TTL and falls back to stale-cache when vendor fails after TTL", async () => {
    const db = createDatabase(":memory:");
    let currentTime = 100_000;

    const vendorClient: IVendorClient = {
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi
        .fn()
        .mockResolvedValueOnce(sampleStocks)
        .mockRejectedValueOnce(new VendorUnavailableError("Vendor down")),
      buyStock: vi.fn(),
    };

    const service = new StockService({
      vendorClient,
      stockCacheRepo: new StockCacheRepository(db),
      cacheTtlMs: 60_000,
      now: () => currentTime,
    });

    const first = await service.listStocks({ limit: 2 });
    expect(first.meta.source).toBe("vendor");
    expect(first.meta.stale).toBe(false);
    expect(first.items).toHaveLength(2);
    expect(first.nextToken).not.toBeNull();

    // Second page within TTL should hit cache
    const second = await service.listStocks({
      limit: 2,
      nextToken: first.nextToken ?? undefined,
    });
    expect(second.meta.source).toBe("cache");
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.symbol).toBe("NVDA");
    expect(second.nextToken).toBeNull();
    expect(vendorClient.fetchAllStocks).toHaveBeenCalledTimes(1);

    // Expire TTL and fail vendor -> stale-cache fallback
    currentTime += 120_000;
    const stale = await service.listStocks();
    expect(stale.meta.source).toBe("stale-cache");
    expect(stale.meta.stale).toBe(true);
    expect(stale.items).toHaveLength(3);

    db.close();
  });

  it("coalesces concurrent cache misses into a single vendor fetch", async () => {
    const db = createDatabase(":memory:");
    let resolveFetch!: (stocks: Stock[]) => void;

    const vendorClient: IVendorClient = {
      fetchStocksPage: vi.fn(),
      fetchAllStocks: vi.fn(
        () =>
          new Promise<Stock[]>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
      buyStock: vi.fn(),
    };

    const service = new StockService({
      vendorClient,
      stockCacheRepo: new StockCacheRepository(db),
      cacheTtlMs: 60_000,
    });

    const p1 = service.listStocks();
    const p2 = service.listStocks();
    const p3 = service.listStocks();

    resolveFetch(sampleStocks);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(vendorClient.fetchAllStocks).toHaveBeenCalledTimes(1);
    expect(r1.items).toHaveLength(3);
    expect(r2.items).toHaveLength(3);
    expect(r3.items).toHaveLength(3);

    db.close();
  });
});
