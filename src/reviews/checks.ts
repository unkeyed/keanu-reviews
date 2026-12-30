import type { CheckRef, CheckRunEvent, Work } from "#events";
import type { UnfinishedRuns } from "#github";
import { Retry } from "#lib";
import {
  type ChannelPr,
  type PrRow,
  findAllByRepoHeadSha,
  findAllByRepoNumbers,
  session,
} from "#pr";
import { releaseAlerts } from "./alerts.ts";
import type { ReviewDeps } from "./deps.ts";

/** How long an alert can wait on a completion whose webhook never arrives. */
export const RECHECK_AFTER_MS = 60_000;
const RECHECK_ATTEMPTS = 6;
/**
 * How soon to look again for a completion that GitHub's list does not show yet. An idle queue
 * is polled up to 5 s apart, so the looks come about 3 s and 10 s after the webhook.
 */
const LAG_RETRIES_MS = [2_000, 6_000];

export async function onCheckRun(deps: ReviewDeps, ev: CheckRunEvent, work: Work): Promise<void> {
  const waiting = await deps.checkJobs.waiting(ev);
  const lagging = await checkPrs(
    deps,
    ev,
    work,
    [ev, ...waiting].flatMap(({ run }) => run ?? []),
  );
  // Only on success: if this job fails, each of them is still queued with its own retries.
  work.signal.throwIfAborted();
  await deps.checkJobs.finish(waiting);
  // The re-check is queued by now, so giving up here, or a restart, costs a minute and no alert.
  const retryAfterMs = LAG_RETRIES_MS[work.attempt - 1];
  if (lagging && retryAfterMs !== undefined) {
    throw new Retry(
      `GitHub does not list a reported completion yet in ${ev.repo}`,
      { sha: ev.headSha },
      retryAfterMs,
    );
  }
}

/** True when, for some PR, GitHub's list is unfinished only because it lags its webhooks. */
async function checkPrs(
  deps: ReviewDeps,
  ev: CheckRunEvent,
  work: Work,
  finished: readonly CheckRef[],
): Promise<boolean> {
  const { repo, headSha } = ev;
  const associated = new Set(ev.prNumbers);
  let rows =
    associated.size > 0
      ? await findAllByRepoNumbers(deps.db, repo, [...associated])
      : await findAllByRepoHeadSha(deps.db, repo, headSha);
  if (rows.length === 0 && associated.size === 0) {
    for (const number of await deps.fetchPrForSha(repo, headSha)) associated.add(number);
    rows = await findAllByRepoNumbers(deps.db, repo, [...associated]);
  }

  const notReady = () =>
    new Retry(`PR channel is not ready for every CI association in ${repo}`, {
      sha: headSha,
      associations: [...associated],
    });
  const missing = associated.size > rows.length;
  if (rows.length === 0) {
    if (missing) throw notReady();
    deps.logger.debug("CI event maps to no tracked PR", { sha: headSha });
    return false;
  }

  let retry: Retry | undefined;
  let lagging = false;
  for (const row of rows) {
    if (!hasChannel(row)) continue;
    if (row.headSha && row.headSha !== headSha) {
      deps.logger.debug("ignoring CI event for a stale head", {
        prId: row.id,
        headSha: row.headSha,
        eventSha: headSha,
      });
      continue;
    }
    try {
      if (await checkPr(deps, row, ev, work, finished)) lagging = true;
    } catch (err) {
      if (!(err instanceof Retry)) throw err;
      retry = err;
    }
  }

  if (missing || rows.some((row) => !row.channelId)) throw notReady();
  if (retry) throw retry;
  return lagging;
}

async function checkPr(
  deps: ReviewDeps,
  row: ChannelPr,
  ev: CheckRunEvent,
  work: Work,
  finished: readonly CheckRef[],
): Promise<boolean> {
  const { checkJobs } = deps;
  const { headSha } = ev;
  const queued = await checkJobs.settle(row, headSha, finished);
  if (ev.run && queued && queued.unfinished.length > 0) {
    deps.logger.debug("CI event needs no listing: other checks are unfinished", {
      prId: row.id,
      headSha,
      unfinished: queued.unfinished.length,
    });
    return false;
  }

  let listed: UnfinishedRuns = { latest: [], superseded: [] };
  const onUnfinished = (runs: UnfinishedRuns) => {
    listed = runs;
  };
  await session(
    deps,
    { kind: "existing", githubPrId: row.githubPrId },
    (s) => releaseAlerts(deps, s, row, { kind: "check_run", onUnfinished }, work.attempt),
    work.signal,
  );
  const reported = queued?.reported ?? finished;
  const hasReported = (run: CheckRef) => reported.some((done) => done.id === run.id);
  // Until GitHub lists that a run finished, an older run of the same check can look newer.
  const misjudged = listed.superseded.some(hasReported);
  if (listed.latest.length === 0 && !misjudged) {
    if (queued) await checkJobs.cancelRecheck(row, headSha, queued);
    return false;
  }
  // GitHub's list can lag its webhooks: never wait for a run that already reported.
  const left = listed.latest.filter((run) => !hasReported(run));
  if (!ev.recheck) {
    if (await checkJobs.scheduleRecheck(row, headSha, left, queued, reported)) {
      return left.length === 0;
    }
    // A fork's events have no PR lane, so they run side by side. Another one saved its listing
    // first, and that listing may still wait for the runs reported here.
    const newer = await checkJobs.settle(row, headSha, finished);
    return newer?.unfinished.length === 0;
  }
  if (work.attempt >= RECHECK_ATTEMPTS) return false;
  await checkJobs.updateRunningRecheck(row, headSha, left);
  throw new Retry(
    `checks are still unfinished for ${row.id}`,
    { headSha, unfinished: listed.latest.length },
    RECHECK_AFTER_MS * 2 ** work.attempt,
  );
}

function hasChannel(row: PrRow): row is ChannelPr {
  return Boolean(row.channelId);
}
