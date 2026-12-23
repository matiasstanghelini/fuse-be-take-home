import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ValidationError } from "../errors.js";
import type { PortfolioService } from "../services/portfolioService.js";
import type { StockService } from "../services/stockService.js";
import type { TradingService } from "../services/tradingService.js";

export interface RouteDependencies {
  stockService: StockService;
  portfolioService: PortfolioService;
  tradingService: TradingService;
}

const listStocksQuerySchema = z.object({
  nextToken: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const portfolioParamsSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, "userId is required")
    .max(128, "userId is too long"),
});

const buyParamsSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(1, "symbol is required")
    .max(16, "symbol is too long")
    .regex(/^[A-Za-z0-9.-]+$/, "symbol contains invalid characters"),
});

const buyBodySchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, "userId is required")
    .max(128, "userId is too long"),
  price: z.number().finite().positive("price must be a positive number"),
  quantity: z
    .number()
    .int("quantity must be an integer")
    .positive("quantity must be greater than 0"),
});

/**
 * Registers strictly the 3 endpoints specified by the Fuse Backend Take-Home:
 *   1. GET  /stocks
 *   2. GET  /users/:userId/portfolio
 *   3. POST /stocks/:symbol/buy
 */
export function registerRoutes(
  app: FastifyInstance,
  deps: RouteDependencies,
): void {
  // 1. List available stocks
  app.get("/stocks", async (request, reply) => {
    const parsedQuery = listStocksQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      throw new ValidationError("Invalid query parameters", {
        issues: parsedQuery.error.issues,
      });
    }

    const result = await deps.stockService.listStocks(parsedQuery.data);
    reply.header("X-Cache", result.meta.source.toUpperCase());
    return {
      status: 200,
      data: {
        items: result.items,
        nextToken: result.nextToken,
      },
      meta: result.meta,
    };
  });

  // 2. Get user portfolio
  app.get("/users/:userId/portfolio", async (request) => {
    const parsedParams = portfolioParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new ValidationError("Invalid userId parameter", {
        issues: parsedParams.error.issues,
      });
    }

    const portfolio = await deps.portfolioService.getUserPortfolio(
      parsedParams.data.userId,
    );
    return {
      status: 200,
      data: portfolio,
    };
  });

  // 3. Execute stock purchase transaction
  app.post("/stocks/:symbol/buy", async (request, reply) => {
    const parsedParams = buyParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new ValidationError("Invalid symbol parameter", {
        issues: parsedParams.error.issues,
      });
    }

    const parsedBody = buyBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw new ValidationError("Invalid purchase payload", {
        issues: parsedBody.error.issues,
      });
    }

    const rawIdempotencyKey = request.headers["idempotency-key"];
    const idempotencyKey =
      typeof rawIdempotencyKey === "string" ? rawIdempotencyKey : undefined;

    const result = await deps.tradingService.buyStock({
      userId: parsedBody.data.userId,
      symbol: parsedParams.data.symbol,
      price: parsedBody.data.price,
      quantity: parsedBody.data.quantity,
      idempotencyKey,
    });

    if (result.idempotentReplay) {
      reply.header("X-Idempotent-Replay", "true");
    }

    return reply.code(result.idempotentReplay ? 200 : 201).send({
      status: result.idempotentReplay ? 200 : 201,
      data: result,
    });
  });
}
