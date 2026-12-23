import { roundMoney, type PortfolioRepository } from "../db/repositories.js";
import type { PortfolioHolding, UserPortfolio } from "../types.js";
import type { StockService } from "./stockService.js";

export class PortfolioService {
  constructor(
    private readonly portfolioRepo: PortfolioRepository,
    private readonly stockService: StockService,
  ) {}

  async getUserPortfolio(userId: string): Promise<UserPortfolio> {
    const storedHoldings = this.portfolioRepo.getByUserId(userId);
    const stockMap =
      storedHoldings.length > 0
        ? await this.stockService.getStockMapBestEffort()
        : new Map();

    let totalShares = 0;
    let totalCostBasis = 0;
    let totalMarketValue = 0;
    let allValued = storedHoldings.length > 0;

    const holdings: PortfolioHolding[] = storedHoldings.map((item) => {
      const marketStock = stockMap.get(item.symbol);
      const currentPrice = marketStock ? marketStock.price : null;
      const currentMarketValue =
        currentPrice !== null ? roundMoney(currentPrice * item.quantity) : null;
      const unrealizedPnl =
        currentMarketValue !== null
          ? roundMoney(currentMarketValue - item.totalCostBasis)
          : null;

      totalShares += item.quantity;
      totalCostBasis = roundMoney(totalCostBasis + item.totalCostBasis);
      if (currentMarketValue !== null) {
        totalMarketValue = roundMoney(totalMarketValue + currentMarketValue);
      } else {
        allValued = false;
      }

      return {
        symbol: item.symbol,
        name: marketStock?.name ?? null,
        quantity: item.quantity,
        averagePurchasePrice: item.averagePurchasePrice,
        totalCostBasis: item.totalCostBasis,
        currentPrice,
        currentMarketValue,
        unrealizedPnl,
        updatedAt: item.updatedAt,
      };
    });

    const computedMarketValue =
      storedHoldings.length === 0 ? 0 : allValued ? totalMarketValue : null;
    const computedUnrealizedPnl =
      computedMarketValue !== null
        ? roundMoney(computedMarketValue - totalCostBasis)
        : null;

    return {
      userId,
      holdings,
      summary: {
        totalPositions: holdings.length,
        totalShares,
        totalCostBasis,
        totalMarketValue: computedMarketValue,
        totalUnrealizedPnl: computedUnrealizedPnl,
      },
    };
  }
}
