import { setTimeout as sleep } from "node:timers/promises";

/** Socket and postgres.js codes, plus Postgres stopping (57P01) and starting up (57P03). */
const LOST_CONNECTION = new Set([
  "CONNECTION_CLOSED",
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "57P01",
  "57P03",
]);

const FIRST_DELAY_MS = 100;
const MAX_DELAY_MS = 1_000;

function lostConnection(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  return (typeof code === "string" && LOST_CONNECTION.has(code)) || lostConnection(err.cause);
}

/**
 * Repeats `attempt` while it fails because the connection was lost, for up to
 * `windowMs` after the first failure. An attempt may have taken effect with only
 * its reply lost, so it must be safe to repeat.
 */
export async function retryLostConnection<T>(
  windowMs: number,
  attempt: (repeat: boolean) => Promise<T>,
): Promise<T> {
  let deadline: number | undefined;
  for (let delayMs = FIRST_DELAY_MS; ; delayMs = Math.min(MAX_DELAY_MS, delayMs * 2)) {
    try {
      return await attempt(deadline !== undefined);
    } catch (err) {
      deadline ??= performance.now() + windowMs;
      if (!lostConnection(err) || performance.now() + delayMs > deadline) throw err;
      await sleep(delayMs);
    }
  }
}
