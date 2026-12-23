import { z } from "zod";

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === "boolean") return val;
    return val.toLowerCase() === "true" || val === "1";
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  DATABASE_PATH: z.string().default("./data/trading.sqlite"),

  VENDOR_API_BASE_URL: z
    .string()
    .url()
    .default("https://api.challenge.fusefinance.com"),
  VENDOR_API_KEY: z
    .string()
    .min(1)
    .default("nSbPbFJfe95BFZufiDwF32UhqZLEVQ5K4wdtJI2e"),
  VENDOR_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),
  VENDOR_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),
  VENDOR_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(10).default(200),

  CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
  CIRCUIT_BREAKER_RESET_TIMEOUT_MS: z.coerce.number().int().min(500).default(30000),

  STOCK_CACHE_TTL_MS: z.coerce.number().int().min(1000).default(240000),

  DAILY_REPORT_ENABLED: booleanFromEnv.default(true),
  DAILY_REPORT_CRON: z.string().default("59 23 * * *"),
  DAILY_REPORT_TIMEZONE: z.string().default("UTC"),
  EMAIL_TRANSPORT: z.enum(["console", "smtp"]).default("console"),
  EMAIL_FROM: z.string().email().default("trading-reports@fuse-challenge.local"),
  EMAIL_TO: z.string().email().default("ops@fuse-challenge.local"),
  REPORT_OUTPUT_DIR: z.string().default("./reports"),

  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_SECURE: booleanFromEnv.default(false),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  return envSchema.parse(env);
}
