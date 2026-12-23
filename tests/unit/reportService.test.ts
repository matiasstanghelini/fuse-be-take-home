import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Transporter } from "nodemailer";
import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "../../src/db/database.js";
import {
  DailyReportRepository,
  TransactionRepository,
} from "../../src/db/repositories.js";
import { ReportService } from "../../src/services/reportService.js";

describe("ReportService", () => {
  it("builds and emails daily summary including succeeded and failed transactions", async () => {
    const db = createDatabase(":memory:");
    const txRepo = new TransactionRepository(db);
    const reportRepo = new DailyReportRepository(db);

    txRepo.insert(
      {
        id: "tx-1",
        userId: "u1",
        symbol: "NVDA",
        quantity: 4,
        requestedPrice: 100,
        executedPrice: 100,
        totalAmount: 400,
        status: "SUCCEEDED",
        failureCode: null,
        failureReason: null,
        idempotencyKey: null,
        vendorReference: null,
        createdAt: "2026-12-23T14:00:00.000Z",
      },
      null,
    );

    txRepo.insert(
      {
        id: "tx-2",
        userId: "u2",
        symbol: "AAPL",
        quantity: 2,
        requestedPrice: 50,
        executedPrice: null,
        totalAmount: null,
        status: "FAILED",
        failureCode: "PRICE_OUT_OF_RANGE",
        failureReason: "Price deviates more than 2%",
        idempotencyKey: null,
        vendorReference: null,
        createdAt: "2026-12-23T15:30:00.000Z",
      },
      null,
    );

    // Different day — must be excluded
    txRepo.insert(
      {
        id: "tx-other-day",
        userId: "u3",
        symbol: "MSFT",
        quantity: 1,
        requestedPrice: 400,
        executedPrice: 400,
        totalAmount: 400,
        status: "SUCCEEDED",
        failureCode: null,
        failureReason: null,
        idempotencyKey: null,
        vendorReference: null,
        createdAt: "2026-12-22T23:59:59.000Z",
      },
      null,
    );

    const sendMail = vi.fn().mockResolvedValue({ messageId: "msg-1" });
    const mockTransporter = { sendMail } as unknown as Transporter;

    const service = new ReportService({
      transactionRepo: txRepo,
      dailyReportRepo: reportRepo,
      emailConfig: {
        transport: "smtp",
        from: "reports@fuse.test",
        to: "ops@fuse.test",
        outputDir: os.tmpdir(),
      },
      transporter: mockTransporter,
      now: () => new Date("2026-12-23T23:59:00.000Z"),
    });

    const first = await service.sendDailyReport({ reportDate: "2026-12-23" });
    expect(first.skipped).toBe(false);
    expect(first.summary.totalTransactions).toBe(2);
    expect(first.summary.succeededCount).toBe(1);
    expect(first.summary.failedCount).toBe(1);
    expect(first.summary.totalVolumeUsd).toBe(400);
    expect(first.summary.successRate).toBe(50);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mailArgs = sendMail.mock.calls[0]?.[0] as {
      subject: string;
      html: string;
      text: string;
    };
    expect(mailArgs.subject).toContain("2026-12-23");
    expect(mailArgs.html).toContain("NVDA");
    expect(mailArgs.html).toContain("PRICE_OUT_OF_RANGE");
    expect(mailArgs.text).toContain("AAPL");

    // Second run without force is skipped (idempotent)
    const second = await service.sendDailyReport({ reportDate: "2026-12-23" });
    expect(second.skipped).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);

    // Force resend works
    const forced = await service.sendDailyReport({
      reportDate: "2026-12-23",
      force: true,
    });
    expect(forced.skipped).toBe(false);
    expect(sendMail).toHaveBeenCalledTimes(2);

    db.close();
  });

  it("writes HTML and JSON report files in console transport mode", async () => {
    const db = createDatabase(":memory:");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fuse-report-"));

    const service = new ReportService({
      transactionRepo: new TransactionRepository(db),
      dailyReportRepo: new DailyReportRepository(db),
      emailConfig: {
        transport: "console",
        from: "reports@fuse.test",
        to: "ops@fuse.test",
        outputDir: tmpDir,
      },
    });

    const result = await service.sendDailyReport({ reportDate: "2026-12-23" });
    expect(result.outputPath).toBe(path.join(tmpDir, "daily-report-2026-12-23.html"));
    expect(fs.existsSync(result.outputPath!)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "daily-report-2026-12-23.json"))).toBe(true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
    db.close();
  });
});
