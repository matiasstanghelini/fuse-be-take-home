import type { StockCacheRepository } from "../db/repositories.js";
import type { PaginatedStocksResponse, Stock } from "../types.js";
import type { IVendorClient } from "../vendor/vendorClient.js";

export interface StockServiceOptions {
  vendorClient: IVendorClient;
  stockCacheRepo: StockCacheRepository;
  cacheTtlMs: number;
  now?: () => number;
}

interface CacheState {
  stocks: Stock[];
  syncedAtMs: number;
  syncedAtIso: string;
}

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

export class StockService {
  private memoryCache: CacheState | null = null;
  private inFlightRefresh: Promise<CacheState> | null = null;
  private readonly vendorClient: IVendorClient;
  private readonly stockCacheRepo: StockCacheRepository;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  constructor(options: StockServiceOptions) {
    this.vendorClient = options.vendorClient;
    this.stockCacheRepo = options.stockCacheRepo;
    this.cacheTtlMs = options.cacheTtlMs;
    this.now = options.now ?? (() => Date.now());
  }

  async listStocks(options: {
    nextToken?: string;
    limit?: number;
  } = {}): Promise<PaginatedStocksResponse> {
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE),
    );
    const { stocks, source, stale, lastSyncedAt } = await this.getCatalog();

    const offset = decodeNextToken(options.nextToken);
    const slice = stocks.slice(offset, offset + pageSize);
    const nextOffset = offset + slice.length;
    const nextToken =
      nextOffset < stocks.length ? encodeNextToken(nextOffset) : null;

    return {
      items: slice,
      nextToken,
      meta: {
        source,
        stale,
        lastSyncedAt,
        totalCached: stocks.length,
      },
    };
  }

  async getStockMapBestEffort(): Promise<Map<string, Stock>> {
    try {
      const { stocks } = await this.getCatalog();
      return new Map(stocks.map((s) => [s.symbol, s]));
    } catch {
      const fallback = this.readFallbackCache();
      if (!fallback) return new Map();
      return new Map(fallback.stocks.map((s) => [s.symbol, s]));
    }
  }

  async getStockBySymbol(symbol: string): Promise<Stock | null> {
    const normalized = symbol.toUpperCase();
    const map = await this.getStockMapBestEffort();
    return map.get(normalized) ?? null;
  }

  private async getCatalog(): Promise<{
    stocks: Stock[];
    source: "vendor" | "cache" | "stale-cache";
    stale: boolean;
    lastSyncedAt: string | null;
  }> {
    const cached = this.getCachedState();
    if (cached && this.now() - cached.syncedAtMs < this.cacheTtlMs) {
      return {
        stocks: cached.stocks,
        source: "cache",
        stale: false,
        lastSyncedAt: cached.syncedAtIso,
      };
    }

    try {
      const fresh = await this.refreshCatalog();
      return {
        stocks: fresh.stocks,
        source: "vendor",
        stale: false,
        lastSyncedAt: fresh.syncedAtIso,
      };
    } catch (error) {
      const fallback = cached ?? this.readFallbackCache();
      if (fallback && fallback.stocks.length > 0) {
        return {
          stocks: fallback.stocks,
          source: "stale-cache",
          stale: true,
          lastSyncedAt: fallback.syncedAtIso,
        };
      }
      throw error;
    }
  }

  private async refreshCatalog(): Promise<CacheState> {
    if (!this.inFlightRefresh) {
      this.inFlightRefresh = (async () => {
        const stocks = await this.vendorClient.fetchAllStocks();
        const sorted = [...stocks].sort((a, b) =>
          a.symbol.localeCompare(b.symbol),
        );
        const syncedAtMs = this.now();
        const syncedAtIso = new Date(syncedAtMs).toISOString();

        this.stockCacheRepo.replaceAll(sorted, syncedAtIso);
        const state: CacheState = {
          stocks: sorted,
          syncedAtMs,
          syncedAtIso,
        };
        this.memoryCache = state;
        return state;
      })().finally(() => {
        this.inFlightRefresh = null;
      });
    }

    return this.inFlightRefresh;
  }

  private getCachedState(): CacheState | null {
    if (this.memoryCache) return this.memoryCache;
    return this.readFallbackCache();
  }

  private readFallbackCache(): CacheState | null {
    const persisted = this.stockCacheRepo.getAll();
    if (persisted.stocks.length === 0 || !persisted.syncedAt) {
      return null;
    }
    const syncedAtMs = Date.parse(persisted.syncedAt);
    if (Number.isNaN(syncedAtMs)) return null;

    const state: CacheState = {
      stocks: persisted.stocks,
      syncedAtMs,
      syncedAtIso: persisted.syncedAt,
    };
    this.memoryCache = state;
    return state;
  }
}

export function encodeNextToken(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeNextToken(token?: string): number {
  if (!token) return 0;
  try {
    const decoded = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    ) as { offset?: unknown };
    if (
      typeof decoded.offset === "number" &&
      Number.isInteger(decoded.offset) &&
      decoded.offset >= 0
    ) {
      return decoded.offset;
    }
    return 0;
  } catch {
    return 0;
  }
}
