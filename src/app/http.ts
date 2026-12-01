import { Hono } from "hono";
import { createDbReadyCheck } from "#db";
import { createGithubWebhookRoute, createSlackCiCommandRoute } from "#ingest";
import type { AppContext } from "./context.ts";
import { createHealthRoutes } from "./health.ts";

export function createHttpApp(ctx: AppContext, nudge: () => void): Hono {
  const { config, db, logger } = ctx;
  const app = new Hono();
  app.route("/", createHealthRoutes(createDbReadyCheck(db), logger));
  app.route(
    "/",
    createGithubWebhookRoute({
      db,
      logger,
      webhookSecret: config.GITHUB_WEBHOOK_SECRET,
      allowedInstallationIds: [config.GITHUB_INSTALLATION_ID],
      nudge,
    }),
  );
  app.route(
    "/",
    createSlackCiCommandRoute({
      db,
      logger,
      signingSecret: config.SLACK_SIGNING_SECRET,
      slackTeamId: config.SLACK_TEAM_ID,
      repos: config.CI_COMMAND_REPOS,
      nudge,
    }),
  );
  for (const route of ctx.routes) app.route("/", route);

  app.onError((err, c) => {
    logger.error("unhandled request error", { err: err.message, path: c.req.path });
    return c.json({ error: "internal_error" }, 500);
  });
  return app;
}
