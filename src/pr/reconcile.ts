import type { PullRequestRow } from "#db";
import { isTerminal, reconcileArrivalKey } from "#events";
import type { PullRequestSnapshot, PullRequestSnapshotFetcher } from "#github";
import { RateLimited, Retry, errMessage, pause } from "#lib";
import type { PrDeps } from "./converge.ts";
import { PullRequestLifecycleBusyError, session } from "./session.ts";
import {
  type PrRow,
  findById,
  listOpenPullRequestsForReconciliation,
  listRecentlyClosedPullRequests,
} from "./store.ts";

export interface ReconciliationSummary {
  /** Pull requests whose GitHub state was read, or whose read failed. */
  checked: number;
  /** GitHub says merged, and the merge path archived the channel. */
  merged: number;
  /** GitHub says closed without merge, and the close path archived the channel. */
  closed: number;
  /** Channels archived by this run, including Slack `already_archived`. */
  archived: number;
  /** Still open, missing, stale, busy, or already closed in the database. */
  skipped: number;
  /** One PR failed; the run continued with the rest. */
  failed: number;
  /** Merges whose #shipped note was not posted because the close was caught late. */
  skippedShipped: number;
  /** Merges whose GitHub merge comment was not posted because the close was caught late. */
  skippedMergeComments: number;
  /** Stopped before the remaining open PRs because the GitHub rate limit ran out. */
  rateLimited: boolean;
  /** Another run was already in progress in this process. */
  overlapped: boolean;
  /** Terminal PRs whose channel had drifted open (late write) and was re-archived. */
  reArchived: number;
  /** Recently closed PRs the re-archive sweep did not get to: shutdown, or a very large workspace. */
  reArchiveUnchecked: number;
}

const RE_ARCHIVE_WINDOW_MS = 7 * 24 * 60 * 60_000;

const MAX_BACKOFF_MS = 120_000;
const MAX_RATE_LIMIT_RETRIES = 3;

// conversations.info is tier 3 (50+/min) and live traffic uses it too. A burst of
// 20 then one per 2.5 s is at most 44 in any minute.
const CHECK_BURST = 20;
const CHECK_INTERVAL_MS = 2_500;
/** Up to this many closed PRs are asked about one by one, which takes under four minutes. */
const DIRECT_CHECK_MAX = 100;

const ZERO: ReconciliationSummary = {
  checked: 0,
  merged: 0,
  closed: 0,
  archived: 0,
  skipped: 0,
  failed: 0,
  skippedShipped: 0,
  skippedMergeComments: 0,
  rateLimited: false,
  overlapped: false,
  reArchived: 0,
  reArchiveUnchecked: 0,
};

function channelArchived(row: PrRow): boolean {
  return row.appliedState !== null && isTerminal(row.appliedState);
}

function outcomeOf(snapshot: PullRequestSnapshot): "merged" | "closed" | undefined {
  if (snapshot.merged) return "merged";
  if (snapshot.state === "closed") return "closed";
  return undefined;
}

export function createClosedPullRequestReconciliation(
  deps: PrDeps,
  fetchSnapshot: PullRequestSnapshotFetcher,
): (signal?: AbortSignal) => Promise<ReconciliationSummary> {
  let inProgress = false;

  return async function runClosedPullRequestReconciliation(signal) {
    if (inProgress) {
      const overlapped = { ...ZERO, overlapped: true };
      deps.logger.info("pull request reconciliation skipped; another run is in progress", {
        ...overlapped,
      });
      return overlapped;
    }

    inProgress = true;
    try {
      return await reconcile(deps, fetchSnapshot, signal);
    } finally {
      inProgress = false;
    }
  };
}

async function reconcile(
  deps: PrDeps,
  fetchSnapshot: PullRequestSnapshotFetcher,
  signal: AbortSignal | undefined,
): Promise<ReconciliationSummary> {
  const { logger } = deps;
  const rows = await listOpenPullRequestsForReconciliation(deps.db);
  const result = { ...ZERO, stillOpen: 0 };

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row) continue;
    const fields = {
      repoFullName: row.repoFullName,
      number: row.number,
      githubPrId: row.githubPrId,
    };

    let fetched: Awaited<ReturnType<PullRequestSnapshotFetcher>>;
    try {
      fetched = await fetchWaitingOutShortLimits(deps, fetchSnapshot, row);
    } catch (error) {
      if (error instanceof RateLimited) {
        result.rateLimited = true;
        logger.warn("pull request reconciliation stopped; GitHub rate limit exhausted", {
          ...fields,
          deferred: rows.length - index,
          retryAfterMs: error.retryAfterMs,
          err: error.message,
        });
        break;
      }
      result.checked += 1;
      result.failed += 1;
      logger.error("pull request reconciliation failed", {
        ...fields,
        err: errMessage(error),
      });
      continue;
    }

    result.checked += 1;
    try {
      await applySnapshot(deps, row, fetched, result);
      if (fetched.remaining === 0) {
        result.rateLimited = true;
        logger.warn("pull request reconciliation stopped; GitHub rate limit exhausted", {
          ...fields,
          deferred: rows.length - index - 1,
          remaining: fetched.remaining,
        });
        break;
      }
    } catch (error) {
      if (error instanceof PullRequestLifecycleBusyError) {
        result.skipped += 1;
        logger.info("pull request reconciliation skipped; lifecycle already in progress", fields);
        continue;
      }
      result.failed += 1;
      logger.error("pull request reconciliation failed", {
        ...fields,
        err: errMessage(error),
      });
    }
  }

  await reArchiveDriftedChannels(deps, result, signal);

  const { stillOpen, ...summary } = result;
  logger.info("pull request reconciliation finished", { ...summary, stillOpen });
  return summary;
}

async function fetchWaitingOutShortLimits(
  deps: PrDeps,
  fetchSnapshot: PullRequestSnapshotFetcher,
  row: Pick<PullRequestRow, "repoFullName" | "number">,
): ReturnType<PullRequestSnapshotFetcher> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchSnapshot(row.repoFullName, row.number);
    } catch (error) {
      const waitMs = error instanceof RateLimited ? error.retryAfterMs : undefined;
      if (waitMs === undefined || waitMs > MAX_BACKOFF_MS || attempt > MAX_RATE_LIMIT_RETRIES) {
        throw error;
      }
      deps.logger.info("GitHub rate limit backoff", {
        repoFullName: row.repoFullName,
        number: row.number,
        waitMs,
        attempt,
      });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/**
 * Picks which closed PRs to check, most recent first. Asking Slack about every
 * channel costs one call per PR, so a long list first names the open channels
 * and only those are confirmed. The listing costs one call per ~1,000 channels
 * in the workspace, archived ones included, which is why a short list asks directly.
 *
 * Only a complete listing may rule a channel out. After a failed one every PR is
 * checked directly. A workspace too big to list in half a call per PR gets direct
 * checks with what is left, so its size never costs more than one call per PR.
 *
 * PR channels are created public. One that was made private since is missing from
 * the listing, so a long list leaves it as it is.
 */
async function pickReArchiveChecks(
  deps: PrDeps,
  rows: Pick<PrRow, "repoFullName" | "number" | "githubPrId" | "channelId">[],
  signal: AbortSignal | undefined,
): Promise<{ picked: Pick<PrRow, "repoFullName" | "number" | "githubPrId" | "channelId">[]; dropped: number }> {
  if (rows.length <= DIRECT_CHECK_MAX || signal?.aborted) return { picked: rows, dropped: 0 };
  const list = await deps.slack.listOpenChannels({
    maxCalls: Math.floor(rows.length / 2),
    signal,
  });
  const { outcome, calls, err } = list;
  const isSeenOpen = (row: Pick<PrRow, "repoFullName" | "number" | "githubPrId" | "channelId">) => row.channelId !== null && list.open.has(row.channelId);
  const seenOpen = rows.filter(isSeenOpen);
  const fields = { closed: rows.length, seenOpen: seenOpen.length, calls };
  if (outcome === "complete") {
    deps.logger.info("re-archive sweep listed the open channels", fields);
    return { picked: seenOpen, dropped: 0 };
  }
  if (outcome === "aborted") return { picked: rows, dropped: 0 };
  deps.logger.warn("re-archive sweep could not list every open channel; checking PRs directly", {
    ...fields,
    outcome,
    err,
  });
  const ordered = [...seenOpen, ...rows.filter((row) => !isSeenOpen(row))];
  const dropped = outcome === "page_limit" ? calls : 0;
  return { picked: ordered.slice(0, rows.length - dropped), dropped };
}

async function reArchiveDriftedChannels(
  deps: PrDeps,
  result: ReconciliationSummary,
  signal: AbortSignal | undefined,
): Promise<void> {
  const since = new Date(Date.now() - RE_ARCHIVE_WINDOW_MS);
  const rows = await listRecentlyClosedPullRequests(deps.db, since);
  const { picked, dropped } = await pickReArchiveChecks(deps, rows, signal);
  let checked = 0;
  for (const row of picked) {
    if (checked >= CHECK_BURST) await pause(CHECK_INTERVAL_MS, signal);
    if (signal?.aborted) break;
    if (!(await reArchiveIfDrifted(deps, row, result, signal))) break;
    checked += 1;
  }
  result.reArchiveUnchecked = dropped + picked.length - checked;
  if (result.reArchiveUnchecked > 0) {
    deps.logger.warn("re-archive sweep left PRs unchecked until the next run", {
      closed: rows.length,
      checked,
      unchecked: result.reArchiveUnchecked,
      stopping: signal?.aborted ?? false,
    });
  }
}

/** Returns false if shutdown cut the check short. */
async function reArchiveIfDrifted(
  deps: PrDeps,
  row: Pick<PrRow, "repoFullName" | "number" | "githubPrId" | "channelId">,
  result: ReconciliationSummary,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const { slack, logger } = deps;
  const channelId = row.channelId;
  if (!channelId) return true;
  const fields = { repoFullName: row.repoFullName, number: row.number, channelId };
  for (let attempt = 1; ; attempt++) {
    try {
      await session(deps, { kind: "existing", githubPrId: row.githubPrId }, async (s) => {
        const fresh = await s.channelPr();
        if (!isTerminal(fresh.currentState) || fresh.channelId !== channelId) return;
        const archived = await slack.isArchived(channelId);
        if (archived !== false) return;
        if (deps.quietArchive) await deps.quietArchive(channelId);
        await slack.archive(channelId);
        result.reArchived += 1;
        logger.info("re-archived PR channel that drifted open after a late write", fields);
      });
      return true;
    } catch (error) {
      if (error instanceof PullRequestLifecycleBusyError) {
        logger.info("re-archive sweep skipped; lifecycle already in progress", fields);
        return true;
      }
      const waitMs = error instanceof Retry ? error.retryAfterMs : undefined;
      if (waitMs !== undefined && waitMs <= MAX_BACKOFF_MS && attempt <= MAX_RATE_LIMIT_RETRIES) {
        // The session has ended, so this wait holds no PR lease.
        logger.info("re-archive sweep rate limit backoff", { ...fields, waitMs, attempt });
        await pause(waitMs, signal);
        if (signal?.aborted) return false;
        continue;
      }
      result.failed += 1;
      logger.error("re-archive sweep failed for a channel", {
        ...fields,
        err: errMessage(error),
      });
      return true;
    }
  }
}

async function applySnapshot(
  deps: PrDeps,
  row: Pick<PullRequestRow, "id" | "repoFullName" | "number" | "githubPrId">,
  fetched: Awaited<ReturnType<PullRequestSnapshotFetcher>>,
  result: ReconciliationSummary & { stillOpen: number },
): Promise<void> {
  const { logger } = deps;
  const fields = {
    repoFullName: row.repoFullName,
    number: row.number,
    githubPrId: row.githubPrId,
  };
  const snapshot = fetched.snapshot;

  if (!snapshot) {
    result.skipped += 1;
    logger.info("pull request reconciliation skipped; GitHub PR not found", fields);
    return;
  }

  const outcome = outcomeOf(snapshot);
  if (!outcome) {
    result.skipped += 1;
    result.stillOpen += 1;
    return;
  }

  if (snapshot.githubPrId !== row.githubPrId || snapshot.number !== row.number) {
    result.failed += 1;
    logger.error("pull request reconciliation failed; GitHub identity did not match", {
      ...fields,
      snapshotId: snapshot.githubPrId,
      snapshotNumber: snapshot.number,
    });
    return;
  }

  const fresh = await findById(deps.db, row.id);
  if (!fresh || channelArchived(fresh) || isTerminal(fresh.currentState)) {
    result.skipped += 1;
    logger.info("pull request reconciliation skipped; already closed or archived", {
      ...fields,
      currentState: fresh?.currentState,
      appliedState: fresh?.appliedState,
    });
    return;
  }

  const cause = {
    kind: "reconcile",
    merged: snapshot.merged,
    arrivalKey: reconcileArrivalKey(new Date()),
  } as const;
  const handled = await session(
    deps,
    { kind: "snapshot", snapshot: { ...snapshot, repo: fresh.repoFullName }, cause },
    async (s) => s.converged,
  );
  if (!handled?.accepted) {
    result.skipped += 1;
    logger.info("pull request reconciliation skipped; GitHub snapshot was stale", fields);
    return;
  }

  const after = await findById(deps.db, row.id);
  if (!after || !channelArchived(after)) {
    result.failed += 1;
    logger.error("pull request reconciliation failed; channel was not archived", {
      ...fields,
      appliedState: after?.appliedState,
    });
    return;
  }

  if (outcome === "merged") result.merged += 1;
  else result.closed += 1;
  result.archived += 1;
  if (handled.skippedShipped) result.skippedShipped += 1;
  if (handled.skippedMergeComment) result.skippedMergeComments += 1;
  logger.info("pull request reconciliation archived channel", {
    ...fields,
    outcome,
    channelId: after.channelId,
    appliedState: after.appliedState,
    skippedShipped: handled.skippedShipped,
    skippedMergeComment: handled.skippedMergeComment,
  });
}
