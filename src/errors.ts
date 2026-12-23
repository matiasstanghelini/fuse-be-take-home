export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class StockNotFoundError extends AppError {
  constructor(symbol: string) {
    super(`Stock '${symbol}' was not found.`, 404, "STOCK_NOT_FOUND", { symbol });
  }
}

export class PriceOutOfRangeError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 422, "PRICE_OUT_OF_RANGE", details);
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message: string) {
    super(message, 409, "IDEMPOTENCY_CONFLICT");
  }
}

export class VendorUnavailableError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 503, "VENDOR_UNAVAILABLE", details);
  }
}

export class VendorRequestError extends AppError {
  public readonly vendorStatus?: number;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      code?: string;
      vendorStatus?: number;
      retryable?: boolean;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(
      message,
      options.statusCode ?? 502,
      options.code ?? "VENDOR_ERROR",
      options.details,
    );
    this.vendorStatus = options.vendorStatus;
    this.retryable = options.retryable ?? false;
  }
}
