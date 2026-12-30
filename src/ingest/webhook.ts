import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type Db, retryLostConnection } from "#db";
import { ignoredReason } from "#events";
import { verifySignature } from "#github";
import type { Logger } from "#lib";
import { enqueueDeliveryJob } from "#queue";

export interface WebhookDeps {
  db: Db;
  logger: Logger;
  webhookSecret: string;
  allowedInstallationIds: string[];
  nudge: () => void;
}

/** GitHub stops waiting after 10 s and never redelivers, so a refused delivery is lost. */
const SAVE_RETRY_WINDOW_MS = 8_000;
/** Each waiting delivery holds its payload (1 MiB at most) in memory; past this, fail at once. */
const MAX_WAITING_SAVES = 200;

export function createGithubWebhookRoute(deps: WebhookDeps): Hono {
  const app = new Hono();
  let saving = 0;

  /** Safe to repeat: a delivery whose first save landed is a duplicate the second time. */
  const save = async (job: Parameters<typeof enqueueDeliveryJob>[1]) => {
    const enqueue = () => enqueueDeliveryJob(deps.db, job);
    if (saving >= MAX_WAITING_SAVES) return enqueue();
    saving++;
    try {
      return await retryLostConnection(SAVE_RETRY_WINDOW_MS, enqueue);
    } finally {
      saving--;
    }
  };

  app.use(
    "/webhooks/github",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );

  app.post("/webhooks/github", async (c) => {
    const raw = await c.req.text(); // exact bytes GitHub signed — do not parse-then-restringify
    const signature = c.req.header("x-hub-signature-256");

    if (!verifySignature(raw, signature, deps.webhookSecret)) {
      deps.logger.warn("webhook signature rejected");
      return c.json({ error: "invalid_signature" }, 401);
    }

    let payload: { action?: string; installation?: { id?: number } };
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    const installationId = payload.installation?.id;
    if (
      installationId === undefined ||
      !deps.allowedInstallationIds.includes(String(installationId))
    ) {
      deps.logger.warn("webhook rejected: installation not allowlisted", { installationId });
      return c.json({ error: "installation_not_allowed" }, 403);
    }

    const deliveryId = c.req.header("x-github-delivery");
    const event = c.req.header("x-github-event");
    if (!deliveryId || !event) {
      return c.json({ error: "missing_headers" }, 400);
    }

    const ignored = ignoredReason(event, payload);
    if (ignored) {
      deps.logger.debug("webhook ignored", {
        deliveryId,
        event,
        action: payload.action,
        reason: ignored,
      });
      return c.json({ ok: true, ignored }, 200);
    }

    const accepted = await save({
      deliveryId,
      event,
      action: payload.action ?? null,
      raw: payload,
    });
    if (!accepted.isNew) {
      deps.logger.info("duplicate delivery ignored", { deliveryId });
      return c.json({ ok: true, deduped: true }, 200);
    }

    deps.nudge();
    return c.json({ ok: true }, 202);
  });

  return app;
}
