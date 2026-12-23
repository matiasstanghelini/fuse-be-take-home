import fs from "node:fs";
import path from "node:path";
import nodemailer, { type Transporter } from "nodemailer";
import {
  roundMoney,
  type DailyReportRepository,
  type TransactionRepository,
} from "../db/repositories.js";
import type { DailyReportSummary, TransactionRecord } from "../types.js";

export interface EmailConfig {
  transport: "console" | "smtp";
  from: string;
  to: string;
  outputDir: string;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
  };
}

export interface ReportServiceOptions {
  transactionRepo: TransactionRepository;
  dailyReportRepo: DailyReportRepository;
  emailConfig: EmailConfig;
  transporter?: Transporter;
  now?: () => Date;
}

export interface SendDailyReportResult {
  reportDate: string;
  skipped: boolean;
  summary: DailyReportSummary;
  outputPath: string | null;
}

export class ReportService {
  private readonly transactionRepo: TransactionRepository;
  private readonly dailyReportRepo: DailyReportRepository;
  private readonly emailConfig: EmailConfig;
  private readonly transporter: Transporter | null;
  private readonly now: () => Date;

  constructor(options: ReportServiceOptions) {
    this.transactionRepo = options.transactionRepo;
    this.dailyReportRepo = options.dailyReportRepo;
    this.emailConfig = options.emailConfig;
    this.now = options.now ?? (() => new Date());

    if (options.transporter) {
      this.transporter = options.transporter;
    } else if (options.emailConfig.transport === "smtp" && options.emailConfig.smtp) {
      this.transporter = nodemailer.createTransport({
        host: options.emailConfig.smtp.host,
        port: options.emailConfig.smtp.port,
        secure: options.emailConfig.smtp.secure,
        auth:
          options.emailConfig.smtp.user && options.emailConfig.smtp.pass
            ? {
                user: options.emailConfig.smtp.user,
                pass: options.emailConfig.smtp.pass,
              }
            : undefined,
      });
    } else {
      this.transporter = null;
    }
  }

  buildDailyReport(reportDate?: string): DailyReportSummary {
    const targetDate = reportDate ?? formatUtcDate(this.now());
    const { startIso, endIso } = getUtcDayRange(targetDate);
    const transactions = this.transactionRepo.findByDateRange(startIso, endIso);

    const succeededTransactions = transactions.filter(
      (tx) => tx.status === "SUCCEEDED",
    );
    const failedTransactions = transactions.filter(
      (tx) => tx.status === "FAILED",
    );

    const totalTransactions = transactions.length;
    const succeededCount = succeededTransactions.length;
    const failedCount = failedTransactions.length;
    const successRate =
      totalTransactions === 0
        ? 100
        : Math.round((succeededCount / totalTransactions) * 10000) / 100;

    const totalVolumeUsd = roundMoney(
      succeededTransactions.reduce(
        (acc, tx) => acc + (tx.totalAmount ?? 0),
        0,
      ),
    );
    const totalSharesPurchased = succeededTransactions.reduce(
      (acc, tx) => acc + tx.quantity,
      0,
    );

    return {
      reportDate: targetDate,
      generatedAt: this.now().toISOString(),
      totalTransactions,
      succeededCount,
      failedCount,
      successRate,
      totalVolumeUsd,
      totalSharesPurchased,
      succeededTransactions,
      failedTransactions,
    };
  }

  async sendDailyReport(options: {
    reportDate?: string;
    force?: boolean;
  } = {}): Promise<SendDailyReportResult> {
    const targetDate = options.reportDate ?? formatUtcDate(this.now());
    const summary = this.buildDailyReport(targetDate);

    if (!options.force) {
      const existing = this.dailyReportRepo.findByDate(targetDate);
      if (existing && existing.status === "SENT") {
        return {
          reportDate: targetDate,
          skipped: true,
          summary,
          outputPath: existing.output_path,
        };
      }
    }

    const subject = `[Fuse Trading] Daily Transaction Report — ${targetDate} (${summary.succeededCount} succeeded, ${summary.failedCount} failed)`;
    const html = renderReportHtml(summary);
    const text = renderReportText(summary);

    let outputPath: string | null = null;

    if (this.transporter) {
      await this.transporter.sendMail({
        from: this.emailConfig.from,
        to: this.emailConfig.to,
        subject,
        text,
        html,
      });
    } else {
      fs.mkdirSync(this.emailConfig.outputDir, { recursive: true });
      const htmlPath = path.join(
        this.emailConfig.outputDir,
        `daily-report-${targetDate}.html`,
      );
      const jsonPath = path.join(
        this.emailConfig.outputDir,
        `daily-report-${targetDate}.json`,
      );
      fs.writeFileSync(htmlPath, html, "utf8");
      fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2), "utf8");
      outputPath = htmlPath;
    }

    this.dailyReportRepo.upsert({
      reportDate: targetDate,
      status: "SENT",
      totalTransactions: summary.totalTransactions,
      succeededCount: summary.succeededCount,
      failedCount: summary.failedCount,
      recipient: this.emailConfig.to,
      outputPath,
      sentAt: this.now().toISOString(),
    });

    return {
      reportDate: targetDate,
      skipped: false,
      summary,
      outputPath,
    };
  }
}

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function getUtcDayRange(dateStr: string): {
  startIso: string;
  endIso: string;
} {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid report date '${dateStr}'. Expected YYYY-MM-DD.`);
  }
  const start = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) {
    throw new Error(`Invalid report date '${dateStr}'.`);
  }
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

export function renderReportText(summary: DailyReportSummary): string {
  const lines: string[] = [
    `Fuse Stock Trading — Daily Transaction Report (${summary.reportDate})`,
    `Generated at: ${summary.generatedAt}`,
    "",
    "SUMMARY",
    `- Total Transactions: ${summary.totalTransactions}`,
    `- Succeeded: ${summary.succeededCount}`,
    `- Failed: ${summary.failedCount}`,
    `- Success Rate: ${summary.successRate}%`,
    `- Total Shares Purchased: ${summary.totalSharesPurchased}`,
    `- Total Volume (USD): $${summary.totalVolumeUsd.toFixed(2)}`,
    "",
    `SUCCEEDED TRANSACTIONS (${summary.succeededCount})`,
  ];

  if (summary.succeededTransactions.length === 0) {
    lines.push("  None");
  } else {
    for (const tx of summary.succeededTransactions) {
      lines.push(
        `  [${tx.createdAt}] ${tx.id} | user=${tx.userId} | ${tx.symbol} x${tx.quantity} @ $${(tx.executedPrice ?? tx.requestedPrice).toFixed(2)} (total=$${(tx.totalAmount ?? 0).toFixed(2)})`,
      );
    }
  }

  lines.push("", `FAILED TRANSACTIONS (${summary.failedCount})`);
  if (summary.failedTransactions.length === 0) {
    lines.push("  None");
  } else {
    for (const tx of summary.failedTransactions) {
      lines.push(
        `  [${tx.createdAt}] ${tx.id} | user=${tx.userId} | ${tx.symbol} x${tx.quantity} @ $${tx.requestedPrice.toFixed(2)} | ${tx.failureCode ?? "ERROR"}: ${tx.failureReason ?? "Unknown"}`,
      );
    }
  }

  return lines.join("\n");
}

export function renderReportHtml(summary: DailyReportSummary): string {
  const renderRows = (txs: TransactionRecord[], failed: boolean): string => {
    if (txs.length === 0) {
      return `<tr><td colspan="${failed ? 7 : 6}" style="padding:12px;color:#64748b;text-align:center;">No transactions</td></tr>`;
    }
    return txs
      .map((tx) => {
        const extraCol = failed
          ? `<td style="padding:8px;border-bottom:1px solid #e2e8f0;color:#b91c1c;">${escapeHtml(tx.failureCode ?? "ERROR")}: ${escapeHtml(tx.failureReason ?? "")}</td>`
          : `<td style="padding:8px;border-bottom:1px solid #e2e8f0;">$${(tx.totalAmount ?? 0).toFixed(2)}</td>`;
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:12px;">${escapeHtml(tx.id.slice(0, 8))}</td>
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${escapeHtml(tx.userId)}</td>
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;font-weight:600;">${escapeHtml(tx.symbol)}</td>
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${tx.quantity}</td>
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;">$${(failed ? tx.requestedPrice : (tx.executedPrice ?? tx.requestedPrice)).toFixed(2)}</td>
          ${extraCol}
          <td style="padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#475569;">${escapeHtml(tx.createdAt)}</td>
        </tr>`;
      })
      .join("\n");
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Daily Trading Report — ${escapeHtml(summary.reportDate)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;max-width:860px;margin:24px auto;padding:0 16px;">
  <h1 style="margin-bottom:4px;">Fuse Stock Trading — Daily Report</h1>
  <p style="margin-top:0;color:#475569;">Date: <strong>${escapeHtml(summary.reportDate)}</strong> · Generated: ${escapeHtml(summary.generatedAt)}</p>

  <table style="width:100%;border-collapse:separate;border-spacing:8px;margin:16px 0;">
    <tr>
      <td style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;">
        <div style="font-size:12px;color:#64748b;">Total Transactions</div>
        <div style="font-size:22px;font-weight:700;">${summary.totalTransactions}</div>
      </td>
      <td style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:12px;">
        <div style="font-size:12px;color:#15803d;">Succeeded</div>
        <div style="font-size:22px;font-weight:700;color:#15803d;">${summary.succeededCount}</div>
      </td>
      <td style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;">
        <div style="font-size:12px;color:#b91c1c;">Failed</div>
        <div style="font-size:22px;font-weight:700;color:#b91c1c;">${summary.failedCount}</div>
      </td>
      <td style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;">
        <div style="font-size:12px;color:#64748b;">Volume (USD)</div>
        <div style="font-size:22px;font-weight:700;">$${summary.totalVolumeUsd.toFixed(2)}</div>
      </td>
    </tr>
  </table>

  <h2 style="margin-top:24px;color:#15803d;">Succeeded Transactions (${summary.succeededCount})</h2>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    <thead>
      <tr style="background:#f1f5f9;text-align:left;">
        <th style="padding:8px;">ID</th>
        <th style="padding:8px;">User</th>
        <th style="padding:8px;">Symbol</th>
        <th style="padding:8px;">Qty</th>
        <th style="padding:8px;">Price</th>
        <th style="padding:8px;">Total</th>
        <th style="padding:8px;">Timestamp</th>
      </tr>
    </thead>
    <tbody>
      ${renderRows(summary.succeededTransactions, false)}
    </tbody>
  </table>

  <h2 style="margin-top:24px;color:#b91c1c;">Failed Transactions (${summary.failedCount})</h2>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    <thead>
      <tr style="background:#f1f5f9;text-align:left;">
        <th style="padding:8px;">ID</th>
        <th style="padding:8px;">User</th>
        <th style="padding:8px;">Symbol</th>
        <th style="padding:8px;">Qty</th>
        <th style="padding:8px;">Requested Price</th>
        <th style="padding:8px;">Reason</th>
        <th style="padding:8px;">Timestamp</th>
      </tr>
    </thead>
    <tbody>
      ${renderRows(summary.failedTransactions, true)}
    </tbody>
  </table>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
