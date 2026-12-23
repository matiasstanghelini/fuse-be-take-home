import { describe, expect, it, vi } from "vitest";
import {
  PriceOutOfRangeError,
  StockNotFoundError,
  VendorUnavailableError,
} from "../../src/errors.js";
import { CircuitBreaker } from "../../src/vendor/circuitBreaker.js";
import { FuseVendorClient } from "../../src/vendor/vendorClient.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("FuseVendorClient", () => {
  it("paginates GET /stocks across nextToken pages", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          status: 200,
          data: {
            items: [{ symbol: "NVDA", name: "NVIDIA", price: 100 }],
            nextToken: "page-2",
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: 200,
          data: {
            items: [{ symbol: "AAPL", name: "Apple", price: 200 }],
          },
        }),
      );

    const client = new FuseVendorClient({
      baseUrl: "https://vendor.test",
      apiKey: "test-key",
      timeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      circuitBreaker: new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 5000 }),
      fetchImpl: fetchMock,
    });

    const stocks = await client.fetchAllStocks();
    expect(stocks).toHaveLength(2);
    expect(stocks.map((s) => s.symbol)).toEqual(["NVDA", "AAPL"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("nextToken=page-2");
  });

  it("retries transient 503 on GET /stocks and succeeds", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ message: "Overloaded" }, 503))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 200,
          data: { items: [{ symbol: "MSFT", name: "Microsoft", price: 420 }] },
        }),
      );

    const client = new FuseVendorClient({
      baseUrl: "https://vendor.test",
      apiKey: "test-key",
      timeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      circuitBreaker: new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 5000 }),
      fetchImpl: fetchMock,
    });

    const page = await client.fetchStocksPage();
    expect(page.items[0]?.symbol).toBe("MSFT");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("maps 400 price mismatch on buyStock to PriceOutOfRangeError without tripping circuit", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 5000 });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ message: "Price is more than 2% from current stock price" }, 400),
    );

    const client = new FuseVendorClient({
      baseUrl: "https://vendor.test",
      apiKey: "test-key",
      timeoutMs: 2000,
      maxRetries: 3,
      retryBaseDelayMs: 1,
      circuitBreaker: cb,
      fetchImpl: fetchMock,
    });

    await expect(client.buyStock("NVDA", 90, 1)).rejects.toBeInstanceOf(
      PriceOutOfRangeError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cb.getState()).toBe("CLOSED");
  });

  it("maps 404 on buyStock to StockNotFoundError", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ message: "Symbol not found" }, 404),
    );

    const client = new FuseVendorClient({
      baseUrl: "https://vendor.test",
      apiKey: "test-key",
      timeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      circuitBreaker: new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 5000 }),
      fetchImpl: fetchMock,
    });

    await expect(client.buyStock("UNKNOWN", 10, 1)).rejects.toBeInstanceOf(
      StockNotFoundError,
    );
  });

  it("does NOT automatically retry POST /buy on 500 to prevent duplicate purchases", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ message: "Internal vendor error" }, 500),
    );

    const client = new FuseVendorClient({
      baseUrl: "https://vendor.test",
      apiKey: "test-key",
      timeoutMs: 2000,
      maxRetries: 3,
      retryBaseDelayMs: 1,
      circuitBreaker: new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 5000 }),
      fetchImpl: fetchMock,
    });

    await expect(client.buyStock("NVDA", 100, 1)).rejects.toBeInstanceOf(
      VendorUnavailableError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
