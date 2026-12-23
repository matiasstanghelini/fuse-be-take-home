# Fuse Stock Trading Service

Production-ready Node.js + TypeScript backend service built for the **Fuse Finance Backend Take-Home Challenge**.

Integrates with Fuse's mock stock vendor API to list available stocks, track user portfolios, execute stock purchases with resilience and idempotency guarantees, and generate/send daily email transaction reports covering both successful and failed trades.

---

## Quick Start

### Prerequisites
- **Node.js >= 22.5** (uses built-in `node:sqlite` — zero native build tools required)

### Run Locally

```bash
# 1. Install dependencies
npm install

# 2. (Optional) Copy environment template — defaults work out of the box
cp .env.example .env

# 3. Start development server
npm run dev
```

The service starts on `http://localhost:3000`.

### Run Tests & Build

```bash
npm run typecheck   # Strict TypeScript check
npm run build       # Compile to dist/
npm test            # Run all unit & integration tests (offline, mocked vendor)
```

---

## API Reference

Per the challenge specification, the service exposes **strictly the 3 required endpoints**:

### 1. List Available Stocks
`GET /stocks`

Query parameters:
- `nextToken` *(optional)*: opaque pagination cursor returned by the previous page
- `limit` *(optional, default `10`, max `100`)*: items per page

Response header `X-Cache` indicates data freshness (`VENDOR`, `CACHE`, or `STALE-CACHE` during vendor outages).

```bash
curl "http://localhost:3000/stocks?limit=10"
```

### 2. Get User Portfolio
`GET /users/:userId/portfolio`

Returns the user's stock holdings (symbol, quantity, weighted average purchase price, cost basis) enriched with current market price and unrealized P&L when available.

```bash
curl "http://localhost:3000/users/user-123/portfolio"
```

### 3. Execute Stock Purchase
`POST /stocks/:symbol/buy`

Headers:
- `Content-Type: application/json`
- `Idempotency-Key` *(optional, recommended)*: prevents duplicate purchases if a client retries a request

Body:
```json
{
  "userId": "user-123",
  "price": 100.00,
  "quantity": 5
}
```

```bash
curl -X POST "http://localhost:3000/stocks/NVDA/buy" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-2026-0001" \
  -d '{"userId":"user-123","price":0.25,"quantity":4}'
```

- Returns `201 Created` on a new successful purchase (or `200 OK` with `X-Idempotent-Replay: true` on an idempotent replay).
- Returns `422 Unprocessable Entity` (`PRICE_OUT_OF_RANGE`) when the requested price deviates more than ±2% from the vendor's current price. Every failed attempt is still persisted so it appears in the daily report.
- Returns `503 Service Unavailable` (`VENDOR_UNAVAILABLE`) if the vendor is unreachable or the circuit breaker is open.

---

## Daily Email Report

A scheduled cron job (`DAILY_REPORT_CRON`, default `59 23 * * *` UTC) aggregates all **succeeded** and **failed** transactions for the day and emails an HTML + plain-text report.

### Trigger Manually via CLI

```bash
# Generate and send today's report
npm run report:send

# Generate report for a specific UTC date (YYYY-MM-DD)
npm run report:send -- --date=2026-12-23

# Force resend even if already sent for that date
npm run report:send -- --date=2026-12-23 --force
```

- **Local default (`EMAIL_TRANSPORT=console`)**: prints the plain-text summary to stdout and saves rendered `daily-report-YYYY-MM-DD.html` and `.json` files in `./reports/` so you can inspect the exact email output with zero SMTP setup.
- **SMTP mode (`EMAIL_TRANSPORT=smtp`)**: delivers the email via Nodemailer using `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS`.

---

## Configuration

See [`.env.example`](./.env.example) for all environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DATABASE_PATH` | `./data/trading.sqlite` | SQLite database file path |
| `VENDOR_API_BASE_URL` | `https://api.challenge.fusefinance.com` | Fuse vendor API base URL |
| `VENDOR_API_KEY` | *(challenge key)* | `x-api-key` header for vendor API |
| `VENDOR_TIMEOUT_MS` | `5000` | Per-request vendor timeout |
| `VENDOR_MAX_RETRIES` | `3` | Max retries for idempotent `GET /stocks` |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | `5` | Consecutive failures to open circuit |
| `CIRCUIT_BREAKER_RESET_TIMEOUT_MS` | `30000` | Cooldown before `HALF_OPEN` probe |
| `STOCK_CACHE_TTL_MS` | `240000` | Stock catalog cache TTL (4 min) |
| `DAILY_REPORT_CRON` | `59 23 * * *` | Daily report cron schedule |
| `EMAIL_TRANSPORT` | `console` | `console` (file + stdout) or `smtp` |

---

## Project Structure

```text
src/
├── app.ts                  # Fastify app factory & dependency wiring
├── server.ts               # Entrypoint with graceful shutdown
├── config.ts               # Zod-validated environment configuration
├── errors.ts               # Structured domain & vendor error hierarchy
├── types.ts                # Core domain TypeScript interfaces
├── cli/
│   └── sendDailyReport.ts  # On-demand CLI trigger for daily reports
├── db/
│   ├── database.ts         # SQLite setup, WAL mode, schema migrations, tx helper
│   └── repositories.ts     # StockCache, Portfolio, Transaction, DailyReport repos
├── jobs/
│   └── dailyReportJob.ts   # node-cron scheduler for daily email reports
├── routes/
│   └── index.ts            # Strictly the 3 required HTTP endpoints
├── services/
│   ├── stockService.ts     # TTL caching, single-flight coalescing, stale fallback
│   ├── portfolioService.ts # Portfolio holdings & live unrealized P&L valuation
│   ├── tradingService.ts   # Purchase execution, atomic ledger, idempotency
│   └── reportService.ts    # Daily aggregation, HTML/text renderer, email delivery
└── vendor/
    ├── circuitBreaker.ts   # CLOSED / OPEN / HALF_OPEN circuit breaker
    ├── retry.ts            # Full-jitter exponential backoff
    └── vendorClient.ts     # Resilient HTTP client for Fuse vendor API
tests/
├── unit/                   # 6 unit test suites
└── integration/            # End-to-end HTTP integration tests via app.inject()
```

For architecture details, trade-offs, and resilience rationale, see [`REPORT.md`](./REPORT.md).
