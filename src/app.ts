import Fastify, { type FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Transporter } from "nodemailer";
import { loadConfig, type AppConfig } from "./config.js";
import { createDatabase } from "./db/database.js";
import {
  DailyReportRepository,
  PortfolioRepository,
  StockCacheRepository,
  TransactionRepository,
} from "./db/repositories.js";
import { AppError } from "./errors.js";
import { DailyReportJob } from "./jobs/dailyReportJob.js";
import { registerRoutes } from "./routes/index.js";
import { PortfolioService } from "./services/portfolioService.js";
import { ReportService } from "./services/reportService.js";
import { StockService } from "./services/stockService.js";
import { TradingService } from "./services/tradingService.js";
import { CircuitBreaker } from "./vendor/circuitBreaker.js";
import { FuseVendorClient, type IVendorClient } from "./vendor/vendorClient.js";

export interface BuildAppOptions {
  config?: AppConfig;
  vendorClient?: IVendorClient;
  transporter?: Transporter;
  enableCron?: boolean;
}

export interface AppContext {
  app: FastifyInstance;
  db: DatabaseSync;
  config: AppConfig;
  stockService: StockService;
  portfolioService: PortfolioService;
  tradingService: TradingService;
  reportService: ReportService;
  dailyReportJob: DailyReportJob | null;
}

export function buildApp(options: BuildAppOptions = {}): AppContext {
  const config = options.config ?? loadConfig();
  const app = Fastify({
    logger:
      config.NODE_ENV === "test"
        ? false
        : {
            level: config.LOG_LEVEL,
          },
  });

  const db = createDatabase(config.DATABASE_PATH);
  const stockCacheRepo = new StockCacheRepository(db);
  const portfolioRepo = new PortfolioRepository(db);
  const transactionRepo = new TransactionRepository(db);
  const dailyReportRepo = new DailyReportRepository(db);

  const circuitBreaker = new CircuitBreaker({
    failureThreshold: config.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    resetTimeoutMs: config.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
  });

  const vendorClient =
    options.vendorClient ??
    new FuseVendorClient({
      baseUrl: config.VENDOR_API_BASE_URL,
      apiKey: config.VENDOR_API_KEY,
      timeoutMs: config.VENDOR_TIMEOUT_MS,
      maxRetries: config.VENDOR_MAX_RETRIES,
      retryBaseDelayMs: config.VENDOR_RETRY_BASE_DELAY_MS,
      circuitBreaker,
    });

  const stockService = new StockService({
    vendorClient,
    stockCacheRepo,
    cacheTtlMs: config.STOCK_CACHE_TTL_MS,
  });

  const portfolioService = new PortfolioService(portfolioRepo, stockService);

  const tradingService = new TradingService({
    db,
    vendorClient,
    portfolioRepo,
    transactionRepo,
  });

  const reportService = new ReportService({
    transactionRepo,
    dailyReportRepo,
    emailConfig: {
      transport: config.EMAIL_TRANSPORT,
      from: config.EMAIL_FROM,
      to: config.EMAIL_TO,
      outputDir: config.REPORT_OUTPUT_DIR,
      smtp: {
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        user: config.SMTP_USER,
        pass: config.SMTP_PASS,
      },
    },
    transporter: options.transporter,
  });

  registerRoutes(app, {
    stockService,
    portfolioService,
    tradingService,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      request.log.warn(
        { code: error.code, statusCode: error.statusCode, details: error.details },
        error.message,
      );
      return reply.code(error.statusCode).send({
        status: error.statusCode,
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      });
    }

    const fastifyError = error as { statusCode?: number; message?: string };
    if (
      typeof fastifyError.statusCode === "number" &&
      fastifyError.statusCode >= 400 &&
      fastifyError.statusCode < 500
    ) {
      return reply.code(fastifyError.statusCode).send({
        status: fastifyError.statusCode,
        error: {
          code: "BAD_REQUEST",
          message: fastifyError.message ?? "Bad Request",
        },
      });
    }

    request.log.error({ err: error }, "Unhandled server error");
    return reply.code(500).send({
      status: 500,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected error occurred.",
      },
    });
  });

  let dailyReportJob: DailyReportJob | null = null;
  const shouldEnableCron = options.enableCron ?? config.DAILY_REPORT_ENABLED;
  if (shouldEnableCron && config.NODE_ENV !== "test") {
    dailyReportJob = new DailyReportJob({
      cronExpression: config.DAILY_REPORT_CRON,
      timezone: config.DAILY_REPORT_TIMEZONE,
      reportService,
      logger: app.log,
    });
  }

  app.addHook("onClose", async () => {
    dailyReportJob?.stop();
    db.close();
  });

  return {
    app,
    db,
    config,
    stockService,
    portfolioService,
    tradingService,
    reportService,
    dailyReportJob,
  };
}
