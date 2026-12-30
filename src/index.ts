import { serve } from "@hono/node-server";
import { createContext, createHttpApp, startBackground } from "#app";
import { type Config, ConfigError, loadConfig } from "#config";
import { errMessage } from "#lib";

// Measured from the stop signal. Docker, like several hosts, kills a container
// 10 s after SIGTERM by default, so everything must be over before that.
const DRAIN_MS = 5_000;
const ANSWER_MS = 8_000;
const SHUTDOWN_DEADLINE_MS = 9_000;

function boot(): void {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const ctx = createContext(config);
  const { logger } = ctx;
  if (ctx.deps.authorPoster) {
    logger.info("quiet archiving + post-as-user enabled (Slack user OAuth configured)");
  }
  const background = startBackground(ctx);
  const server = serve(
    { fetch: createHttpApp(ctx, background.nudge).fetch, port: config.PORT },
    (info) => {
      logger.info("service listening", { port: info.port, env: config.NODE_ENV });
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });
    const after = (ms: number) =>
      new Promise<"timeout">((resolve) => setTimeout(resolve, ms, "timeout"));
    const drained = after(DRAIN_MS);
    const deadline = after(SHUTDOWN_DEADLINE_MS);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    if ((await Promise.race([background.stop(), drained])) === "timeout") {
      logger.warn("handing unfinished work to the next process", { afterMs: DRAIN_MS });
      const result = await background.handBack({
        answerMs: ANSWER_MS - DRAIN_MS,
        giveUpMs: SHUTDOWN_DEADLINE_MS - DRAIN_MS,
      });
      logger.info("unfinished work handed back", { ...result });
    }
    if ((await Promise.race([closed, deadline])) === "timeout") {
      logger.warn("shutdown deadline reached", { deadlineMs: SHUTDOWN_DEADLINE_MS });
    }
    const close = ctx.close().catch((err) => {
      logger.error("database close failed", { err: errMessage(err) });
    });
    await Promise.race([close, deadline]);
    process.exit(exitCode);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  const fatal = (kind: string) => (err: unknown) => {
    logger.error(kind, {
      err: errMessage(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    void shutdown(kind, 1);
  };
  process.on("unhandledRejection", fatal("unhandled rejection"));
  process.on("uncaughtException", fatal("uncaught exception"));
}

boot();
