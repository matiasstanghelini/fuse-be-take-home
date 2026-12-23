import {
  PriceOutOfRangeError,
  StockNotFoundError,
  VendorRequestError,
  VendorUnavailableError,
} from "../errors.js";
import type { Stock } from "../types.js";
import { CircuitBreaker, CircuitBreakerOpenError } from "./circuitBreaker.js";
import { withRetry } from "./retry.js";

export interface VendorClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  circuitBreaker: CircuitBreaker;
  fetchImpl?: typeof fetch;
}

export interface VendorStocksPage {
  items: Stock[];
  nextToken: string | null;
}

export interface VendorBuyResponse {
  status: number;
  message?: string;
  data?: Record<string, unknown>;
}

export interface IVendorClient {
  fetchStocksPage(nextToken?: string): Promise<VendorStocksPage>;
  fetchAllStocks(): Promise<Stock[]>;
  buyStock(symbol: string, price: number, quantity: number): Promise<VendorBuyResponse>;
}

interface RawVendorStock {
  symbol: string;
  name: string;
  price: number;
  change?: number;
  sector?: string;
  lastUpdated?: string;
}

interface RawVendorStocksResponse {
  status?: number;
  data?: {
    items?: RawVendorStock[];
    nextToken?: string | null;
  };
}

export class FuseVendorClient implements IVendorClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly fetchImpl: typeof fetch;

  constructor(options: VendorClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs;
    this.maxRetries = options.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.circuitBreaker = options.circuitBreaker;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async fetchStocksPage(nextToken?: string): Promise<VendorStocksPage> {
    const url = new URL(`${this.baseUrl}/stocks`);
    if (nextToken) {
      url.searchParams.set("nextToken", nextToken);
    }

    return this.executeWithCircuitBreaker(
      () =>
        withRetry(() => this.performGetStocks(url.toString()), {
          maxRetries: this.maxRetries,
          baseDelayMs: this.retryBaseDelayMs,
          shouldRetry: (error) =>
            error instanceof VendorRequestError && error.retryable,
        }),
      (error) => error instanceof VendorRequestError && error.retryable,
    );
  }

  async fetchAllStocks(): Promise<Stock[]> {
    const allStocks: Stock[] = [];
    const seenTokens = new Set<string>();
    let nextToken: string | undefined = undefined;
    const maxPages = 100;

    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.fetchStocksPage(nextToken);
      allStocks.push(...result.items);

      if (!result.nextToken || seenTokens.has(result.nextToken)) {
        break;
      }
      seenTokens.add(result.nextToken);
      nextToken = result.nextToken;
    }

    return allStocks;
  }

  /**
   * Executes a stock purchase against the vendor API.
   *
   * Financial safety note: POST /stocks/:symbol/buy is NOT blindly retried on
   * ambiguous timeouts or 5xx responses because the vendor does not expose an
   * idempotency-key contract; retrying could result in duplicate purchases.
   */
  async buyStock(
    symbol: string,
    price: number,
    quantity: number,
  ): Promise<VendorBuyResponse> {
    const normalizedSymbol = encodeURIComponent(symbol.toUpperCase());
    const url = `${this.baseUrl}/stocks/${normalizedSymbol}/buy`;

    return this.executeWithCircuitBreaker(
      async () => {
        const response = await this.doFetch(url, {
          method: "POST",
          headers: {
            "x-api-key": this.apiKey,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ price, quantity }),
        });

        const payload = await safeParseJson(response);

        if (response.ok) {
          return {
            status: response.status,
            message: extractMessage(payload),
            data: isRecord(payload) ? payload : undefined,
          };
        }

        const vendorMessage =
          extractMessage(payload) ??
          `Vendor rejected purchase with HTTP ${response.status}`;

        if (response.status === 404) {
          throw new StockNotFoundError(symbol.toUpperCase());
        }

        if (response.status === 400 || response.status === 422) {
          if (/price|2%|tolerance|range|mismatch/i.test(vendorMessage)) {
            throw new PriceOutOfRangeError(vendorMessage, {
              symbol: symbol.toUpperCase(),
              requestedPrice: price,
              vendorStatus: response.status,
            });
          }
          throw new VendorRequestError(vendorMessage, {
            statusCode: 422,
            code: "VENDOR_REJECTED_ORDER",
            vendorStatus: response.status,
            retryable: false,
          });
        }

        if (response.status === 429 || response.status >= 500) {
          throw new VendorUnavailableError(vendorMessage, {
            vendorStatus: response.status,
          });
        }

        throw new VendorRequestError(vendorMessage, {
          statusCode: 502,
          code: "VENDOR_ERROR",
          vendorStatus: response.status,
          retryable: false,
        });
      },
      (error) =>
        error instanceof VendorUnavailableError ||
        (error instanceof VendorRequestError && error.retryable),
    );
  }

  private async performGetStocks(url: string): Promise<VendorStocksPage> {
    const response = await this.doFetch(url, {
      method: "GET",
      headers: {
        "x-api-key": this.apiKey,
        accept: "application/json",
      },
    });

    const payload = await safeParseJson(response);

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new VendorRequestError(
        extractMessage(payload) ?? `Vendor GET /stocks returned HTTP ${response.status}`,
        {
          statusCode: retryable ? 503 : 502,
          code: retryable ? "VENDOR_UNAVAILABLE" : "VENDOR_ERROR",
          vendorStatus: response.status,
          retryable,
        },
      );
    }

    const parsed = payload as RawVendorStocksResponse | null;
    const rawItems = parsed?.data?.items;
    if (!Array.isArray(rawItems)) {
      throw new VendorRequestError("Vendor returned malformed stocks payload", {
        statusCode: 502,
        code: "VENDOR_MALFORMED_RESPONSE",
        retryable: true,
      });
    }

    const items: Stock[] = rawItems.map((item) => ({
      symbol: String(item.symbol).toUpperCase(),
      name: String(item.name ?? item.symbol),
      price: Number(item.price),
      change: Number(item.change ?? 0),
      sector: String(item.sector ?? "Unknown"),
      lastUpdated: String(item.lastUpdated ?? new Date().toISOString()),
    }));

    return {
      items,
      nextToken: parsed?.data?.nextToken ?? null,
    };
  }

  private async doFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const isTimeout =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      throw new VendorRequestError(
        isTimeout
          ? `Vendor request timed out after ${this.timeoutMs}ms`
          : `Network error communicating with vendor: ${error instanceof Error ? error.message : String(error)}`,
        {
          statusCode: 503,
          code: isTimeout ? "VENDOR_TIMEOUT" : "VENDOR_NETWORK_ERROR",
          retryable: true,
        },
      );
    }
  }

  private async executeWithCircuitBreaker<T>(
    operation: () => Promise<T>,
    isCountableFailure: (error: unknown) => boolean,
  ): Promise<T> {
    try {
      return await this.circuitBreaker.execute(operation, isCountableFailure);
    } catch (error) {
      if (error instanceof CircuitBreakerOpenError) {
        throw new VendorUnavailableError(error.message, {
          retryAfterMs: error.retryAfterMs,
        });
      }
      throw error;
    }
  }
}

async function safeParseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  if (typeof payload.message === "string" && payload.message.trim().length > 0) {
    return payload.message;
  }
  if (typeof payload.error === "string" && payload.error.trim().length > 0) {
    return payload.error;
  }
  if (isRecord(payload.data) && typeof payload.data.message === "string") {
    return payload.data.message;
  }
  return undefined;
}
