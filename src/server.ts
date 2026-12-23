import { buildApp } from "./app.js";

async function start(): Promise<void> {
  const { app, config, dailyReportJob } = buildApp();

  dailyReportJob?.start();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down gracefully...");
    await app.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: config.PORT, host: config.HOST });
}

start().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
