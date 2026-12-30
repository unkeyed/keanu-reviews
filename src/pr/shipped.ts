import type { PrId } from "#lib";
import { type PrView, SlackApiError, channelSink, createLedger, keys } from "#slack";
import type { PrDeps } from "./converge.ts";

export type ShippedDeps = Pick<PrDeps, "db" | "slack" | "logger" | "shippedChannel">;

export interface ShippedInput {
  prId: PrId;
  pr: PrView;
  authorLabel: () => Promise<string>;
}

export async function notifyShipped(deps: ShippedDeps, input: ShippedInput): Promise<void> {
  if (!deps.shippedChannel) return;
  const ledger = createLedger(deps.db);
  const key = keys.shipped(input.prId);
  if (await ledger.sentTs(key)) return;
  const announce = (channel: string) =>
    ledger.deliver(key, channelSink(deps.slack, channel), async () => ({
      message: { kind: "shipped", pr: input.pr, authorLabel: await input.authorLabel() },
    }));

  // Finding the ID lists every channel in the workspace, archived ones included.
  // On a large workspace that runs into Slack's rate limit and never finishes, so
  // post to the name and list only if Slack refuses it, which posts nothing.
  const ref = deps.slack.channelRef(deps.shippedChannel);
  try {
    await announce(ref);
    return;
  } catch (error) {
    const refused = error instanceof SlackApiError && !error.transient;
    if (!ref.startsWith("#") || !refused) throw error;
  }

  const channelId = await deps.slack.resolveChannel(deps.shippedChannel);
  if (!channelId) {
    deps.logger.warn("shipped channel not found; skipping announcement", {
      shippedChannel: deps.shippedChannel,
    });
    return;
  }

  await announce(channelId);
}
