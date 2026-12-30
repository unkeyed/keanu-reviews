import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Db, type JobRow, jobs, processedDeliveries } from "#db";
import { type CheckRef, RECHECK_ACTION, jobPrKeys } from "#events";
import { hasChannel, laneHasChannel } from "#pr";
import { type CheckJobs, RECHECK_AFTER_MS } from "#reviews";

export const LEASE_MS = 60_000;

export interface JobInput {
  deliveryId: string;
  event: string;
  action: string | null;
  raw: unknown;
}

export async function enqueueDeliveryJob(db: Db, input: JobInput): Promise<{ isNew: boolean }> {
  const marker = db
    .$with("marker")
    .as(
      db
        .insert(processedDeliveries)
        .values({ deliveryId: input.deliveryId })
        .onConflictDoNothing({ target: processedDeliveries.deliveryId })
        .returning({ deliveryId: processedDeliveries.deliveryId }),
    );
  const [inserted] = await db
    .with(marker)
    .insert(jobs)
    .select((qb) =>
      qb
        .select({
          id: marker.deliveryId,
          deliveryId: marker.deliveryId,
          event: sql`${input.event}::text`.as("event"),
          action: sql`${input.action}::text`.as("action"),
          raw: sql`${JSON.stringify(input.raw)}::jsonb`.as("raw"),
          status: sql`'pending'::job_status`.as("status"),
          attempts: sql`0`.as("attempts"),
          claimedAt: sql`null::timestamptz`.as("claimed_at"),
          availableAt: sql`now()`.as("available_at"),
          createdAt: sql`now()`.as("created_at"),
          lanes: sql`${sql.param(jobPrKeys(input.event, input.raw))}::text[]`.as("lanes"),
        })
        .from(marker),
    )
    .returning({ id: jobs.id });
  return { isNew: inserted !== undefined };
}

const running = alias(jobs, "running");

// The payload has the repo name as GitHub spells it, which the indexed lookup needs.
const claimNeedsChannel = sql<boolean>`exists (
  select 1 from unnest(${jobs.lanes}) as lane
  where not ${hasChannel(sql`${jobs.raw} -> 'repository' ->> 'full_name'`, sql`split_part(lane, '#', 2)::int`)}
)`;

// The same test for every waiting job, written so Postgres can join the backlog to the PRs as sets.
const noneNeedsChannel = sql`not exists (
  select 1 from ${jobs} as queued cross join unnest(queued.lanes) as lane
  where queued.id = ${jobs.id} and queued.status in ('pending', 'processing')
    and not ${laneHasChannel(sql`lane`)}
)`;

/**
 * A delivery is saved with both times equal, on the database's clock. It is due at once, even
 * when that clock is ahead of ours. A delay replaces `available_at`, and a retry's is on our clock.
 */
const neverDelayed = eq(jobs.availableAt, jobs.createdAt);

/**
 * Another process was claiming an earlier job of the same PR at this very moment: its row was
 * locked, so this claim passed over it, and this snapshot does not show it as running yet. Any
 * other claim would have taken that job first, as it is due and touches no PR that this one does not.
 * Names are spelled out because drizzle drops the table from columns in `returning`.
 */
const claimOvertook = (now: Date) => sql<boolean>`exists (
  select 1 from jobs as earlier
  where (earlier.status = 'processing' or (earlier.status = 'pending' and
      (earlier.available_at = earlier.created_at
        or earlier.available_at <= ${now.toISOString()}::timestamptz)))
    and earlier.lanes && jobs.lanes and earlier.lanes <@ jobs.lanes
    and (earlier.available_at, earlier.created_at, earlier.id)
      < (jobs.available_at, jobs.created_at, jobs.id)
)`;

export type ClaimedJob = JobRow & {
  /** One of the job's PRs has no channel yet, so whatever the event is, the job may create it. */
  needsChannel: boolean;
  /** An earlier job of the same PR is starting in another process, so this one must go back. */
  overtook: boolean;
};

export async function claimNextJob(
  db: Db,
  skipNeedsChannel = false,
): Promise<ClaimedJob | undefined> {
  const now = new Date();
  const leaseExpiredAt = new Date(now.getTime() - LEASE_MS);
  const laneBusy = db
    .select({ id: running.id })
    .from(running)
    .where(
      and(
        eq(running.status, "processing"),
        gt(running.claimedAt, leaseExpiredAt),
        sql`${running.lanes} && ${jobs.lanes}`,
      ),
    );
  const next = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        or(
          and(eq(jobs.status, "pending"), or(neverDelayed, lte(jobs.availableAt, now))),
          and(
            eq(jobs.status, "processing"),
            or(isNull(jobs.claimedAt), lte(jobs.claimedAt, leaseExpiredAt)),
          ),
        ),
        notExists(laneBusy),
        skipNeedsChannel ? noneNeedsChannel : undefined,
      ),
    )
    .orderBy(asc(jobs.availableAt), asc(jobs.createdAt))
    .limit(1)
    .for("update", { skipLocked: true });
  const [claimed] = await db
    .update(jobs)
    .set({ status: "processing", claimedAt: now, attempts: sql`${jobs.attempts} + 1` })
    .where(eq(jobs.id, next))
    .returning({
      ...getTableColumns(jobs),
      needsChannel: claimNeedsChannel,
      overtook: claimOvertook(now),
    });
  return claimed as ClaimedJob | undefined;
}

const currentClaim = (job: JobRow) =>
  and(
    eq(jobs.id, job.id),
    eq(jobs.status, "processing"),
    eq(jobs.attempts, job.attempts),
    job.claimedAt ? eq(jobs.claimedAt, job.claimedAt) : isNull(jobs.claimedAt),
  );

export async function renewJobLease(db: Db, job: JobRow, now: Date): Promise<JobRow | undefined> {
  const rows = await db
    .update(jobs)
    .set({ claimedAt: now })
    .where(currentClaim(job))
    .returning({ id: jobs.id });
  return rows.length > 0 ? { ...job, claimedAt: now } : undefined;
}

export async function completeJob(db: Db, job: JobRow): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "done", raw: null, claimedAt: null })
    .where(currentClaim(job))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

export async function failJob(db: Db, job: JobRow): Promise<void> {
  await db.update(jobs).set({ status: "failed", claimedAt: null }).where(currentClaim(job));
}

export async function rescheduleJob(db: Db, job: JobRow, retryAt: Date): Promise<void> {
  await db
    .update(jobs)
    .set({ status: "pending", claimedAt: null, availableAt: retryAt })
    .where(currentClaim(job));
}

export async function releaseJob(db: Db, job: JobRow, notBefore?: Date): Promise<void> {
  await db
    .update(jobs)
    .set({
      status: "pending",
      claimedAt: null,
      attempts: sql`${jobs.attempts} - 1`,
      ...(notBefore ? { availableAt: notBefore } : {}),
    })
    .where(currentClaim(job));
}

export async function resetFailedJob(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "pending", attempts: 0, claimedAt: null, availableAt: new Date() })
    .where(and(eq(jobs.id, id), eq(jobs.status, "failed"), isNotNull(jobs.raw)))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

export async function pruneJobHistory(
  db: Db,
  before: Date,
): Promise<{ jobs: number; deliveries: number }> {
  const deletedJobs = await db
    .delete(jobs)
    .where(and(eq(jobs.status, "done"), lt(jobs.availableAt, before)))
    .returning({ id: jobs.id });
  const deletedDeliveries = await db
    .delete(processedDeliveries)
    .where(
      and(
        lt(processedDeliveries.seenAt, before),
        notExists(
          db
            .select({ id: jobs.id })
            .from(jobs)
            .where(eq(jobs.deliveryId, processedDeliveries.deliveryId)),
        ),
      ),
    )
    .returning({ deliveryId: processedDeliveries.deliveryId });
  return { jobs: deletedJobs.length, deliveries: deletedDeliveries.length };
}

const WAITING_CHECKS_LIMIT = 500;
// Keeps the row small. Waiting for fewer runs than are unfinished only means listing sooner.
const UNFINISHED_LIMIT = 200;

const checkRunPayload = (repo: string, headSha: string, prNumbers: readonly number[]) => ({
  repository: { full_name: repo },
  check_run: {
    status: "completed",
    head_sha: headSha,
    pull_requests: prNumbers.map((number) => ({ number })),
  },
});

/** How long after a pull request event a check may still be registering. */
const CHECKS_REGISTER_MS = 60_000;

const recheckId = (pr: { id: string }, headSha: string) => `${RECHECK_ACTION}:${pr.id}@${headSha}`;

const recheckDue = sql`now() + ${RECHECK_AFTER_MS} * interval '1 millisecond'`;

const newVersion = () => `${RECHECK_ACTION}:${randomUUID()}`;

/** A newer run of the same check also ends the wait for the one it replaced. */
const replaces = (done: CheckRef, run: CheckRef) =>
  done.id === run.id || (run.name !== undefined && done.name?.trim() === run.name);

const recheckPayload = (
  pr: { repoFullName: string; number: number },
  headSha: string,
  unfinished: readonly CheckRef[],
) => ({
  action: RECHECK_ACTION,
  ...checkRunPayload(pr.repoFullName, headSha, [pr.number]),
  unfinished: unfinished.slice(0, UNFINISHED_LIMIT),
});

export function createCheckJobs(db: Db): CheckJobs {
  return {
    async waiting({ repo, headSha, prNumbers }) {
      const lanes = jobPrKeys("check_run", checkRunPayload(repo, headSha, prNumbers));
      const rows = await db
        .select({
          jobId: jobs.id,
          id: sql<string | null>`${jobs.raw}->'check_run'->>'id'`,
          name: sql<string | null>`${jobs.raw}->'check_run'->>'name'`,
        })
        .from(jobs)
        .where(
          and(
            eq(jobs.status, "pending"),
            eq(jobs.event, "check_run"),
            sql`${jobs.action} is distinct from ${RECHECK_ACTION}`,
            sql`${jobs.lanes} = ${sql.param(lanes)}::text[]`,
            sql`${jobs.raw}->'check_run'->>'head_sha' = ${headSha}`,
            sql`${jobs.raw}->'repository'->>'full_name' = ${repo}`,
          ),
        )
        .limit(WAITING_CHECKS_LIMIT);
      return rows.map(({ jobId, id, name }) => ({
        jobId,
        run: id ? { id: Number(id), name: name ?? undefined } : undefined,
      }));
    },

    async finish(waiting) {
      if (waiting.length === 0) return;
      const ids = waiting.map(({ jobId }) => jobId);
      await db
        .update(jobs)
        .set({ status: "done", raw: null, claimedAt: null })
        .where(and(inArray(jobs.id, ids), eq(jobs.status, "pending")));
    },

    async settle(pr, headSha, finished) {
      const queued = and(eq(jobs.id, recheckId(pr, headSha)), eq(jobs.status, "pending"));
      // Goes round again only when another worker changed the row in between.
      for (;;) {
        const [row] = await db
          .select({ raw: jobs.raw, version: jobs.deliveryId })
          .from(jobs)
          .where(queued);
        if (!row) return undefined;
        const before = (row.raw as { unfinished: CheckRef[] }).unfinished;
        if (before.length === 0) return { unfinished: [], version: row.version };
        const unfinished = before.filter((run) => !finished.some((done) => replaces(done, run)));
        const version = newVersion();
        const written = await db
          .update(jobs)
          .set({
            deliveryId: version,
            raw: recheckPayload(pr, headSha, unfinished),
            attempts: 0,
            // Only ever sooner: a steady stream of events must not keep pushing it back.
            availableAt: sql`least(${jobs.availableAt}, ${recheckDue})`,
          })
          .where(and(queued, eq(jobs.deliveryId, row.version)))
          .returning({ id: jobs.id });
        if (written.length > 0) return { unfinished, version };
      }
    },

    async scheduleRecheck(pr, headSha, unfinished, replacing) {
      const raw = recheckPayload(pr, headSha, unfinished);
      const rows = await db
        .insert(jobs)
        .values({
          id: recheckId(pr, headSha),
          deliveryId: newVersion(),
          event: "check_run",
          action: RECHECK_ACTION,
          raw,
          availableAt: recheckDue,
          lanes: jobPrKeys("check_run", raw),
        })
        .onConflictDoUpdate({
          target: jobs.id,
          set: {
            deliveryId: sql`excluded.delivery_id`,
            raw: sql`excluded.raw`,
            status: "pending",
            attempts: 0,
            claimedAt: null,
            availableAt: sql`case when ${jobs.status} = 'pending'
              then least(${jobs.availableAt}, excluded.available_at) else excluded.available_at end`,
          },
          setWhere: or(
            inArray(jobs.status, ["done", "failed"]),
            and(eq(jobs.status, "pending"), eq(jobs.deliveryId, replacing?.version ?? "")),
          ),
        })
        .returning({ id: jobs.id });
      return rows.length > 0;
    },

    async updateRunningRecheck(pr, headSha, unfinished) {
      await db
        .update(jobs)
        .set({ raw: recheckPayload(pr, headSha, unfinished) })
        .where(and(eq(jobs.id, recheckId(pr, headSha)), eq(jobs.status, "processing")));
    },

    async cancelRecheck(pr, headSha, seen) {
      await db
        .update(jobs)
        .set({ status: "done", raw: null })
        .where(
          and(
            eq(jobs.id, recheckId(pr, headSha)),
            eq(jobs.status, "pending"),
            eq(jobs.deliveryId, seen.version),
          ),
        );
    },

    async noneExpected(pr) {
      const [lane] = jobPrKeys("pull_request", {
        repository: { full_name: pr.repoFullName },
        pull_request: { number: pr.number },
      });
      const repoPrefix = `${pr.repoFullName.toLowerCase()}#`;
      // A request that is being retried may be the one that first brought this head.
      const [row] = await db
        .select({
          none: sql<boolean>`coalesce(
            max(${jobs.createdAt}) filter (where ${jobs.action} is distinct from 'review_requested')
              < now() - ${CHECKS_REGISTER_MS} * interval '1 millisecond'
            and not bool_or(${jobs.status} = 'pending' and ${jobs.attempts} > 0)
            and not exists (
              select 1 from ${jobs} as run
              where run.event = 'check_run' and exists (
                select 1 from unnest(run.lanes) as lane where starts_with(lane, ${repoPrefix})
              )
            ), false)`,
        })
        .from(jobs)
        .where(and(eq(jobs.event, "pull_request"), sql`${jobs.lanes} && array[${lane}]::text[]`));
      return row?.none ?? false;
    },
  };
}
