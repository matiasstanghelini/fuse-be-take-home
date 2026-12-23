import cron, { type ScheduledTask } from "node-cron";
import type { FastifyBaseLogger } from "fastify";
import type { ReportService } from "../services/reportService.js";

export interface DailyReportJobOptions {
  cronExpression: string;
  timezone: string;
  reportService: ReportService;
  logger: FastifyBaseLogger;
}

export class DailyReportJob {
  private task: ScheduledTask | null = null;
  private readonly cronExpression: string;
  private readonly timezone: string;
  private readonly reportService: ReportService;
  private readonly logger: FastifyBaseLogger;

  constructor(options: DailyReportJobOptions) {
    if (!cron.validate(options.cronExpression)) {
      throw new Error(`Invalid DAILY_REPORT_CRON expression: ${options.cronExpression}`);
    }
    this.cronExpression = options.cronExpression;
    this.timezone = options.timezone;
    this.reportService = options.reportService;
    this.logger = options.logger;
  }

  start(): void {
    if (this.task) return;
    this.task = cron.schedule(
      this.cronExpression,
      async () => {
        try {
          const result = await this.reportService.sendDailyReport();
          this.logger.info(
            {
              reportDate: result.reportDate,
              skipped: result.skipped,
              totalTransactions: result.summary.totalTransactions,
              succeeded: result.summary.succeededCount,
              failed: result.summary.failedCount,
              outputPath: result.outputPath,
            },
            "Daily transaction report job completed",
          );
        } catch (error) {
          this.logger.error({ err: error }, "Daily transaction report job failed");
        }
      },
      { timezone: this.timezone },
    );
    this.logger.info(
      { cronExpression: this.cronExpression, timezone: this.timezone },
      "Scheduled daily transaction report job",
    );
  }

  stop(): void {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
  }
}
