# Architecture & Engineering Decisions Report

## 1. High-Level Architecture

```text
                         ┌──────────────────────────────────────────────┐
                         │           Fastify HTTP Server                │
                         │  GET /stocks                                 │
                         │  GET /users/:userId/portfolio                │
                         │  POST /stocks/:symbol/buy                    │
                         └──────────────────────┬───────────────────────┘
                                                │
                 ┌──────────────────────────────┼──────────────────────────────┐
                 ▼                              ▼                              ▼
        ┌────────────────┐             ┌────────────────┐             ┌────────────────┐
        │  StockService  │             │PortfolioService│             │ TradingService │
        │ - 4m TTL cache │             │ - Holdings     │             │ - Idempotency  │
        │ - Single-flight│             │ - Live P&L     │             │ - Atomic Tx    │
        │ - Stale fallback             └────────┬───────┘             └────────┬───────┘
        └────────┬───────┘                      │                              │
                 │                              ▼                              │
                 │                   ┌────────────────────┐                    │
                 │                   │   SQLite (WAL)     │◄───────────────────┘
                 │                   │ - stocks_cache     │
                 │                   │ - portfolio_holdings
                 │                   │ - transactions     │
                 │                   │ - daily_reports    │
                 │                   └──────────┬─────────┘
                 ▼                              │
      ┌────────────────────┐                    ▼
      │  FuseVendorClient  │          ┌──────────────────┐         ┌──────────────────┐
      │ - AbortSignal 5s   │          │  ReportService   │◄────────│  DailyReportJob  │
      │ - Jittered Retries │          │ - HTML + Text    │         │  (node-cron)     │
      │ - Circuit Breaker  │          │ - SMTP / Console │         │  + CLI runner    │
      └─────────┬──────────┘          └──────────────────┘         └──────────────────┘
                │
                ▼
  https://api.challenge.fusefinance.com
```

---

## 2. Key Design Decisions & Trade-Offs

### 2.1 Handling the 5-Minute Vendor Price Window
The vendor updates stock prices every 5 minutes and exposes a paginated `GET /stocks` endpoint (~42 stocks across 5 pages).

- **Two-tier cache (in-memory + SQLite `stocks_cache`)** with a **4-minute default TTL (`240s`)**: stays within the 5-minute refresh window while eliminating redundant multi-page vendor round trips on every client read.
- **Single-flight request coalescing (`inFlightRefresh`)**: if 50 clients hit `GET /stocks` simultaneously when the cache expires, only **one** vendor pagination sweep executes; all concurrent callers share the same promise, preventing cache-stampede outages.
- **Stale-while-error fallback**: if the vendor fails or the circuit breaker is open after TTL expiry, `GET /stocks` serves the last known good catalog from memory/SQLite with `X-Cache: STALE-CACHE` and `meta.stale: true` rather than returning a hard `503`.

### 2.2 Handling Vendor Unreliability Safely (Fintech Semantics)
Because the vendor is explicitly not 100% reliable, `FuseVendorClient` layers three protections:

1. **Per-request timeouts** via `AbortSignal.timeout(VENDOR_TIMEOUT_MS)` so hung vendor sockets never exhaust server resources.
2. **Full-jitter exponential backoff retries** on idempotent `GET /stocks` calls for transient errors (network failures, timeouts, HTTP `429`, and `5xx`).
3. **Circuit Breaker (`CLOSED → OPEN → HALF_OPEN`)** that trips after `N` consecutive infrastructure failures and fails fast during outages, while **ignoring business rejections** (like `400/422` price-out-of-range or `404` unknown symbol) so normal user errors never trip the breaker.

**Crucial financial safety decision — No blind retries on `POST /stocks/:symbol/buy`:**
Because the vendor API does not expose an idempotency-key header on `POST /stocks/:symbol/buy`, automatically retrying a timed-out or `500` purchase request could execute a **duplicate buy** if the vendor actually processed the first attempt. Instead:
- `POST /stocks/:symbol/buy` executes once against the vendor and records a `FAILED` transaction if it times out or returns `5xx`.
- Our own API accepts an optional `Idempotency-Key` header stored with a request fingerprint (`userId|symbol|price|quantity`) in SQLite. Safe client retries with the same key replay the original outcome (`X-Idempotent-Replay: true`), while reusing a key with different parameters returns `409 Conflict`.

### 2.3 Persistence & Accounting Integrity
- **Node.js built-in `node:sqlite` (`DatabaseSync`) in WAL mode**: gives full ACID transactions, zero external database setup for reviewers running locally, and zero native `node-gyp` compilation friction.
- **Atomic ledger + portfolio updates (`BEGIN IMMEDIATE`)**: when a vendor buy succeeds, inserting the `SUCCEEDED` row into `transactions` and updating `portfolio_holdings` (quantity, total cost basis, weighted average purchase price) happen inside a single SQLite transaction.
- **Auditability of failures**: failed purchase attempts (including ±2% price mismatches and vendor outages) are recorded in `transactions` with `status = 'FAILED'`, `failure_code`, and `failure_reason`, never touching `portfolio_holdings`, and automatically flowing into the daily report.

### 2.4 Daily Email Report Architecture
- **Idempotent report ledger (`daily_reports`)**: tracks each UTC date's sent status so process restarts or duplicate triggers do not double-email operators (overridable with `--force` on the CLI).
- **Zero-friction local verification**: defaults to `EMAIL_TRANSPORT=console`, which outputs the plain-text summary and writes the full rendered HTML + JSON report to `./reports/`. Switching to real email delivery requires only setting `EMAIL_TRANSPORT=smtp` and SMTP credentials.
- **Dual execution**: runs automatically on a `node-cron` schedule inside the service and can be invoked on demand via `npm run report:send`.

### 2.5 Strict Scope Adherence
The challenge explicitly notes that only the 3 specified endpoints and the daily report process are considered. Accordingly, no extraneous user-management or transaction-listing endpoints were added, keeping the HTTP surface minimal, focused, and easy to audit.

---

## 3. Production Scaling Path

If evolving this service for high-throughput multi-instance production deployment:
1. **Database**: swap SQLite for **PostgreSQL** with row-level locking (`SELECT ... FOR UPDATE`) on portfolio positions and a proper migration tool (e.g. Drizzle or Knex).
2. **Shared Cache & Coordination**: move the stock catalog cache and circuit-breaker state to **Redis** with a single background worker refreshing prices every ~60–120s.
3. **Outbox / Reconciliation**: introduce a `PENDING` transaction state before calling the vendor and a background reconciliation worker to resolve ambiguous vendor timeouts.
4. **Distributed Cron**: move the daily email report out of the API process into an isolated worker (EventBridge Scheduler, Kubernetes CronJob, or BullMQ repeatable job) backed by a transactional email provider (Resend / SES).
5. **Observability**: export OpenTelemetry traces, Prometheus metrics (vendor latency, circuit state, trade success/failure rates), and structured Pino logs.
