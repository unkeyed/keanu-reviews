import type { CheckRef, CheckRunEvent, Work } from "#events";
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

export async function onCheckRun(deps: ReviewDeps, ev: CheckRunEvent, work: Work): Promise<void> {
  const waiting = await deps.checkJobs.waiting(ev);
  await checkPrs(
    deps,
    ev,
    work,
    [ev, ...waiting].flatMap(({ run }) => run ?? []),
  );
  // Only on success: if this job fails, each of them is still queued with its own retries.
  work.signal.throwIfAborted();
  await deps.checkJobs.finish(waiting);
}

async function checkPrs(
  deps: ReviewDeps,
  ev: CheckRunEvent,
  work: Work,
  finished: readonly CheckRef[],
): Promise<void> {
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
    return;
  }

  let retry: Retry | undefined;
  for (const row of rows) {
    if (!hasChannel(row)) continue;
    if (row.headSha && row.headSha !== headSha) {
      deps.logger.debug("ignoring CI event for a stale head", {
        prId: row.id,
        headSha: row.headSha,
        eventSha: headSha,
      });
      // A force-push can bring this commit back, so its re-check must not wait for these runs.
      await deps.checkJobs.settle(row, headSha, finished);
      continue;
    }
    try {
      await checkPr(deps, row, ev, work, finished);
    } catch (err) {
      if (!(err instanceof Retry)) throw err;
      retry = err;
    }
  }

  if (missing || rows.some((row) => !row.channelId)) throw notReady();
  if (retry) throw retry;
}

async function checkPr(
  deps: ReviewDeps,
  row: ChannelPr,
  ev: CheckRunEvent,
  work: Work,
  finished: readonly CheckRef[],
): Promise<void> {
  const { checkJobs } = deps;
  const { headSha } = ev;
  const queued = await checkJobs.settle(row, headSha, finished);
  if (ev.run && queued && queued.unfinished.length > 0) {
    deps.logger.debug("CI event needs no listing: other checks are unfinished", {
      prId: row.id,
      headSha,
      unfinished: queued.unfinished.length,
    });
    return;
  }

  let listed: CheckRef[] = [];
  const onUnfinished = (runs: CheckRef[]) => {
    listed = runs;
  };
  await session(
    deps,
    { kind: "existing", githubPrId: row.githubPrId },
    (s) => releaseAlerts(deps, s, row, { kind: "check_run", onUnfinished }, work.attempt),
    work.signal,
  );
  if (listed.length === 0) {
    if (queued) await checkJobs.cancelRecheck(row, headSha, queued);
    return;
  }
  // GitHub's list can lag its webhooks: never wait for a run that already reported.
  const left = listed.filter((run) => !finished.some((done) => done.id === run.id));
  if (!ev.recheck) {
    if (!(await checkJobs.scheduleRecheck(row, headSha, left, queued))) {
      // A fork's events have no PR lane, so they run side by side. Another one saved its listing
      // first, and that listing may still wait for the runs reported here.
      await checkJobs.settle(row, headSha, finished);
    }
    return;
  }
  if (work.attempt >= RECHECK_ATTEMPTS) return;
  await checkJobs.updateRunningRecheck(row, headSha, left);
  throw new Retry(
    `checks are still unfinished for ${row.id}`,
    { headSha, unfinished: listed.length },
    RECHECK_AFTER_MS * 2 ** work.attempt,
  );
}

function hasChannel(row: PrRow): row is ChannelPr {
  return Boolean(row.channelId);
}
