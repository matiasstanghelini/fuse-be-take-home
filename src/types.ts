export interface Stock {
  symbol: string;
  name: string;
  price: number;
  change: number;
  sector: string;
  lastUpdated: string;
}

export interface PaginatedStocksResponse {
  items: Stock[];
  nextToken: string | null;
  meta: {
    source: "vendor" | "cache" | "stale-cache";
    stale: boolean;
    lastSyncedAt: string | null;
    totalCached: number;
  };
}

export interface PortfolioHolding {
  symbol: string;
  name: string | null;
  quantity: number;
  averagePurchasePrice: number;
  totalCostBasis: number;
  currentPrice: number | null;
  currentMarketValue: number | null;
  unrealizedPnl: number | null;
  updatedAt: string;
}

export interface UserPortfolio {
  userId: string;
  holdings: PortfolioHolding[];
  summary: {
    totalPositions: number;
    totalShares: number;
    totalCostBasis: number;
    totalMarketValue: number | null;
    totalUnrealizedPnl: number | null;
  };
}

export type TransactionStatus = "SUCCEEDED" | "FAILED";

export interface TransactionRecord {
  id: string;
  userId: string;
  symbol: string;
  quantity: number;
  requestedPrice: number;
  executedPrice: number | null;
  totalAmount: number | null;
  status: TransactionStatus;
  failureCode: string | null;
  failureReason: string | null;
  idempotencyKey: string | null;
  vendorReference: string | null;
  createdAt: string;
}

export interface BuyStockRequest {
  userId: string;
  symbol: string;
  price: number;
  quantity: number;
  idempotencyKey?: string;
}

export interface BuyStockResult {
  transaction: TransactionRecord;
  holding: {
    symbol: string;
    quantity: number;
    averagePurchasePrice: number;
  };
  idempotentReplay: boolean;
}

export interface DailyReportSummary {
  reportDate: string;
  generatedAt: string;
  totalTransactions: number;
  succeededCount: number;
  failedCount: number;
  successRate: number;
  totalVolumeUsd: number;
  totalSharesPurchased: number;
  succeededTransactions: TransactionRecord[];
  failedTransactions: TransactionRecord[];
}
