import { loadConfig } from "../config.js";
import { createDatabase } from "../db/database.js";
import {
  DailyReportRepository,
  TransactionRepository,
} from "../db/repositories.js";
import { ReportService, renderReportText } from "../services/reportService.js";

function parseArgs(argv: string[]): { reportDate?: string; force: boolean } {
  let reportDate: string | undefined;
  let force = false;

  for (const arg of argv) {
    if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("--date=")) {
      reportDate = arg.slice("--date=".length);
    }
  }

  return { reportDate, force };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { reportDate, force } = parseArgs(process.argv.slice(2));
  const db = createDatabase(config.DATABASE_PATH);

  try {
    const reportService = new ReportService({
      transactionRepo: new TransactionRepository(db),
      dailyReportRepo: new DailyReportRepository(db),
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
    });

    const result = await reportService.sendDailyReport({ reportDate, force });
    console.log(renderReportText(result.summary));
    console.log("");
    if (result.skipped) {
      console.log(
        `Report for ${result.reportDate} was already sent. Re-run with --force to resend.`,
      );
    } else if (result.outputPath) {
      console.log(`Report written to: ${result.outputPath}`);
    } else {
      console.log(`Report emailed to ${config.EMAIL_TO}`);
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error("Failed to send daily report:", error);
  process.exit(1);
});
