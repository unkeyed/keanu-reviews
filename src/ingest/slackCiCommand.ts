import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Db } from "#db";
import {
  KEANU_SLASH_COMMAND,
  SLACK_CI_COMMAND_EVENT,
  ciCommandHelp,
  parseCiCommandArgs,
  slackCiCommandRaw,
} from "#events";
import { findGithubLoginBySlackUser } from "#identity";
import type { Logger } from "#lib";
import { findByChannelId } from "#pr";
import { enqueueDeliveryJob } from "#queue";
import { verifySlackSignature } from "#slack";

export const SLACK_CI_COMMAND_PATH = "/slack/keanu";

export interface SlackCiCommandDeps {
  db: Db;
  logger: Logger;
  signingSecret: string;
  slackTeamId: string;
  /** Lowercase `owner/repo` names whose CI listens for Keanu's dispatches. */
  repos: ReadonlySet<string>;
  nudge: () => void;
  now?: () => number;
}

const ephemeral = (text: string) => ({ response_type: "ephemeral", text });

const helpText = () =>
  [
    "Run a CI command in a PR's channel.",
    ...ciCommandHelp().map((c) => `• \`${c.usage}\` ${c.summary}`),
  ].join("\n");

/**
 * The `/keanu` slash command. It answers from what it can check at once
 * (the channel's PR, the repo, the caller's linked GitHub account) and queues
 * the rest, so the dispatch runs in the PR's lane with retries.
 */
export function createSlackCiCommandRoute(deps: SlackCiCommandDeps): Hono {
  const app = new Hono();

  app.use(SLACK_CI_COMMAND_PATH, async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
  });

  app.use(
    SLACK_CI_COMMAND_PATH,
    bodyLimit({
      maxSize: 64 * 1024,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );

  app.post(SLACK_CI_COMMAND_PATH, async (c) => {
    const rawBody = await c.req.text();
    if (
      !verifySlackSignature({
        signingSecret: deps.signingSecret,
        timestamp: c.req.header("x-slack-request-timestamp"),
        signature: c.req.header("x-slack-signature"),
        rawBody,
        now: deps.now,
      })
    ) {
      deps.logger.warn("slack command signature rejected");
      return c.json({ error: "invalid_signature" }, 401);
    }

    const params = new URLSearchParams(rawBody);
    if (params.get("team_id") !== deps.slackTeamId) {
      deps.logger.warn("slack command workspace rejected");
      return c.json({ error: "workspace_not_allowed" }, 403);
    }
    const slackUserId = params.get("user_id");
    const channelId = params.get("channel_id");
    const triggerId = params.get("trigger_id");
    if (!slackUserId || !channelId || !triggerId) {
      return c.json({ error: "missing_fields" }, 400);
    }

    const command = parseCiCommandArgs(params.get("text") ?? "");
    if (command.kind === "help") return c.json(ephemeral(helpText()));

    const pr = await findByChannelId(deps.db, channelId);
    if (!pr) {
      return c.json(ephemeral(`Run \`${KEANU_SLASH_COMMAND}\` in a PR's channel.`));
    }
    if (!deps.repos.has(pr.repoFullName.toLowerCase())) {
      return c.json(ephemeral(`CI commands aren't turned on for ${pr.repoFullName}.`));
    }
    const requestedBy = await findGithubLoginBySlackUser(deps.db, slackUserId);
    if (!requestedBy) {
      return c.json(
        ephemeral("Link your GitHub account with `/link-github` first, so CI knows who asked."),
      );
    }

    const accepted = await enqueueDeliveryJob(deps.db, {
      deliveryId: `slack:${triggerId}`,
      event: SLACK_CI_COMMAND_EVENT,
      action: command.name,
      raw: slackCiCommandRaw({
        repo: pr.repoFullName,
        number: pr.number,
        command: command.name,
        requestedBy,
        triggerId,
      }),
    });
    if (accepted.isNew) deps.nudge();
    return c.json(
      ephemeral(
        `Sending \`${KEANU_SLASH_COMMAND} ${command.name}\` to CI for PR #${pr.number}. The answer posts in this channel.`,
      ),
    );
  });

  return app;
}
