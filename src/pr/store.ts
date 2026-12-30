import { randomUUID } from "node:crypto";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  type Db,
  type PullRequestRow,
  pullRequestLifecycleClaims,
  pullRequests,
  retryLostConnection,
} from "#db";
import type { PrState } from "#events";
import type { ArrivalKey, PrId } from "#lib";

export const prId = (repoFullName: string, number: number): PrId =>
  `${repoFullName}#${number}` as PrId;

export type PrRow = Omit<PullRequestRow, "id"> & { id: PrId };

export interface PrSourceInput {
  repoFullName: string;
  number: number;
  githubPrId: number;
  currentState: PrState;
  preserveTerminalState?: boolean;
  headSha?: string | null;
  sourceUpdatedAt?: Date | null;
  sourceArrivalKey?: ArrivalKey | null;
}

interface SourceResult {
  row: PrRow;
  sourceAccepted: boolean;
  /** Another event had already stored this head. A retry of this one does not count. */
  headKnown: boolean;
}

export async function applyPullRequestSource(db: Db, input: PrSourceInput): Promise<SourceResult> {
  const id = prId(input.repoFullName, input.number);
  const now = new Date();
  const values = {
    id,
    repoFullName: input.repoFullName,
    number: input.number,
    githubPrId: input.githubPrId,
    currentState: input.currentState,
    headSha: input.headSha ?? null,
    sourceUpdatedAt: input.sourceUpdatedAt ?? null,
    sourceArrivalKey: input.sourceArrivalKey ?? null,
    updatedAt: now,
  };
  const sourceGuard = input.sourceUpdatedAt
    ? input.sourceArrivalKey
      ? or(
          isNull(pullRequests.sourceUpdatedAt),
          lt(pullRequests.sourceUpdatedAt, input.sourceUpdatedAt),
          and(
            eq(pullRequests.sourceUpdatedAt, input.sourceUpdatedAt),
            or(
              isNull(pullRequests.sourceArrivalKey),
              lte(pullRequests.sourceArrivalKey, input.sourceArrivalKey),
            ),
          ),
        )
      : or(
          isNull(pullRequests.sourceUpdatedAt),
          lte(pullRequests.sourceUpdatedAt, input.sourceUpdatedAt),
        )
    : undefined;
  const [row] = await db
    .insert(pullRequests)
    .values(values)
    .onConflictDoUpdate({
      target: pullRequests.githubPrId,
      set: {
        repoFullName: values.repoFullName,
        number: values.number,
        currentState: input.preserveTerminalState
          ? sql`case when ${pullRequests.currentState} in ('closed', 'merged')
                then ${pullRequests.currentState} else excluded.current_state end`
          : values.currentState,
        ...(input.sourceUpdatedAt !== undefined ? { sourceUpdatedAt: values.sourceUpdatedAt } : {}),
        ...(input.sourceArrivalKey !== undefined
          ? { sourceArrivalKey: values.sourceArrivalKey }
          : {}),
        ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
        updatedAt: now,
      },
      ...(sourceGuard ? { setWhere: sourceGuard } : {}),
    })
    .returning({
      ...getTableColumns(pullRequests),
      // A subquery still sees the row as it was before this statement.
      headKnown: sql<boolean>`exists (
        select 1 from ${pullRequests} as before
        where before.github_pr_id = ${input.githubPrId}
          and before.head_sha = ${values.headSha}
          and before.source_arrival_key is distinct from ${values.sourceArrivalKey}
      )`,
    });
  if (row) {
    const { headKnown, ...stored } = row;
    return { row: stored as PrRow, sourceAccepted: true, headKnown };
  }

  const existing = await findByGithubPrId(db, input.githubPrId);
  if (!existing) throw new Error(`PR upsert returned no row for GitHub PR ${input.githubPrId}`);
  return { row: existing, sourceAccepted: false, headKnown: false };
}

export const PULL_REQUEST_LIFECYCLE_LEASE_MS = 5 * 60_000;

/**
 * An orphaned lease blocks its PR until it expires, so outlast a database
 * restart. A shutdown does not wait this long: it gives up at its own deadline.
 */
const LEASE_RETRY_WINDOW_MS = 15_000;

export interface PullRequestLifecycleClaim {
  githubPrId: number;
  claimToken: string;
  claimedAt: Date;
}

export async function claimPullRequestLifecycle(
  db: Db,
  githubPrId: number,
  options: { now?: Date; leaseMs?: number } = {},
): Promise<PullRequestLifecycleClaim | undefined> {
  const now = options.now ?? new Date();
  const leaseExpiredAt = new Date(
    now.getTime() - (options.leaseMs ?? PULL_REQUEST_LIFECYCLE_LEASE_MS),
  );
  const claimToken = randomUUID();

  // The token is new to this call, so finding it on a repeat means our first
  // attempt landed and only its reply was lost.
  return retryLostConnection(LEASE_RETRY_WINDOW_MS, async () => {
    const [inserted] = await db
      .insert(pullRequestLifecycleClaims)
      .values({ githubPrId, claimToken, claimedAt: now })
      .onConflictDoNothing({ target: pullRequestLifecycleClaims.githubPrId })
      .returning();
    if (inserted) return inserted;

    const [reclaimed] = await db
      .update(pullRequestLifecycleClaims)
      .set({ claimToken, claimedAt: now })
      .where(
        and(
          eq(pullRequestLifecycleClaims.githubPrId, githubPrId),
          or(
            lte(pullRequestLifecycleClaims.claimedAt, leaseExpiredAt),
            eq(pullRequestLifecycleClaims.claimToken, claimToken),
          ),
        ),
      )
      .returning();
    return reclaimed;
  });
}

export async function pullRequestLifecycleClaimedAt(
  db: Db,
  githubPrId: number,
): Promise<Date | undefined> {
  const [held] = await db
    .select({ claimedAt: pullRequestLifecycleClaims.claimedAt })
    .from(pullRequestLifecycleClaims)
    .where(eq(pullRequestLifecycleClaims.githubPrId, githubPrId));
  return held?.claimedAt;
}

export async function renewPullRequestLifecycle(
  db: Db,
  claim: PullRequestLifecycleClaim,
  now: Date,
): Promise<boolean> {
  const rows = await db
    .update(pullRequestLifecycleClaims)
    .set({ claimedAt: now })
    .where(
      and(
        eq(pullRequestLifecycleClaims.githubPrId, claim.githubPrId),
        eq(pullRequestLifecycleClaims.claimToken, claim.claimToken),
      ),
    )
    .returning({ githubPrId: pullRequestLifecycleClaims.githubPrId });
  return rows.length > 0;
}

export async function releasePullRequestLifecycle(
  db: Db,
  claim: PullRequestLifecycleClaim,
): Promise<boolean> {
  return retryLostConnection(LEASE_RETRY_WINDOW_MS, async (repeat) => {
    const rows = await db
      .delete(pullRequestLifecycleClaims)
      .where(
        and(
          eq(pullRequestLifecycleClaims.githubPrId, claim.githubPrId),
          eq(pullRequestLifecycleClaims.claimToken, claim.claimToken),
        ),
      )
      .returning({ githubPrId: pullRequestLifecycleClaims.githubPrId });
    // On a repeat, no row most likely means the first attempt deleted it.
    return rows.length > 0 || repeat;
  });
}

export async function deleteLifecycleClaimsBefore(db: Db, before: Date): Promise<number> {
  const rows = await db
    .delete(pullRequestLifecycleClaims)
    .where(lt(pullRequestLifecycleClaims.claimedAt, before))
    .returning({ githubPrId: pullRequestLifecycleClaims.githubPrId });
  return rows.length;
}

export async function setChannel(
  db: Db,
  id: PrId,
  channelId: string,
  rootMessageTs: string | null,
  channelNameVersion?: number,
): Promise<void> {
  await db
    .update(pullRequests)
    .set({
      channelId,
      rootMessageTs,
      ...(channelNameVersion !== undefined ? { channelNameVersion } : {}),
      updatedAt: new Date(),
    })
    .where(eq(pullRequests.id, id));
}

/** SQL condition: this PR has a channel. Uses the unique index, so the repo must be spelled as stored. */
export const hasChannel = (repoFullName: SQL, number: SQL): SQL => sql`exists (
  select 1 from ${pullRequests} as pr
  where pr.repo_full_name = ${repoFullName} and pr.number = ${number} and pr.channel_id is not null
)`;

/** The same for a job lane (`jobPrKeys`), whose repo is lowercased, so it joins on the number alone. */
export const laneHasChannel = (lane: SQL): SQL => sql`exists (
  select 1 from ${pullRequests} as pr
  where pr.number = split_part(${lane}, '#', 2)::int
    and starts_with(${lane}, lower(pr.repo_full_name) || '#')
    and pr.channel_id is not null
)`;

export async function claimMergeComment(db: Db, id: PrId, now: Date): Promise<boolean> {
  const rows = await db
    .update(pullRequests)
    .set({ mergeCommentPostedAt: now })
    .where(and(eq(pullRequests.id, id), isNull(pullRequests.mergeCommentPostedAt)))
    .returning({ id: pullRequests.id });
  return rows.length > 0;
}

export async function releaseMergeComment(db: Db, id: PrId): Promise<void> {
  await db.update(pullRequests).set({ mergeCommentPostedAt: null }).where(eq(pullRequests.id, id));
}

export async function claimCrossReview(db: Db, githubPrId: number, now: Date): Promise<boolean> {
  const rows = await db
    .update(pullRequests)
    .set({ crossReviewRequestedAt: now })
    .where(
      and(eq(pullRequests.githubPrId, githubPrId), isNull(pullRequests.crossReviewRequestedAt)),
    )
    .returning({ id: pullRequests.id });
  return rows.length > 0;
}

export async function releaseCrossReview(db: Db, githubPrId: number): Promise<void> {
  await db
    .update(pullRequests)
    .set({ crossReviewRequestedAt: null })
    .where(eq(pullRequests.githubPrId, githubPrId));
}

export async function markSlackStateApplied(
  db: Db,
  id: PrId,
  state: PrState,
  appliedChannelName: string,
): Promise<void> {
  await db
    .update(pullRequests)
    .set({ appliedState: state, appliedChannelName, updatedAt: new Date() })
    .where(eq(pullRequests.id, id));
}

export async function findByRepoNumber(
  db: Db,
  repoFullName: string,
  number: number,
): Promise<PrRow | undefined> {
  const [row] = await db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.repoFullName, repoFullName), eq(pullRequests.number, number)))
    .limit(1);
  return row as PrRow | undefined;
}

export async function findAllByRepoNumbers(
  db: Db,
  repoFullName: string,
  numbers: number[],
): Promise<PrRow[]> {
  if (numbers.length === 0) return [];
  const rows = await db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.repoFullName, repoFullName), inArray(pullRequests.number, numbers)));
  const byNumber = new Map((rows as PrRow[]).map((row) => [row.number, row]));
  return numbers.flatMap((number) => {
    const row = byNumber.get(number);
    return row ? [row] : [];
  });
}

export async function findByGithubPrId(db: Db, githubPrId: number): Promise<PrRow | undefined> {
  const [row] = await db
    .select()
    .from(pullRequests)
    .where(eq(pullRequests.githubPrId, githubPrId))
    .limit(1);
  return row as PrRow | undefined;
}

export async function findById(db: Db, id: string): Promise<PrRow | undefined> {
  const [row] = await db.select().from(pullRequests).where(eq(pullRequests.id, id)).limit(1);
  return row as PrRow | undefined;
}

export async function listOpenPullRequestsForReconciliation(db: Db) {
  return db
    .select({
      repoFullName: pullRequests.repoFullName,
      number: pullRequests.number,
      githubPrId: pullRequests.githubPrId,
      id: pullRequests.id,
    })
    .from(pullRequests)
    .where(
      and(
        inArray(pullRequests.currentState, ["draft", "pr"]),
        or(
          isNull(pullRequests.appliedState),
          and(ne(pullRequests.appliedState, "closed"), ne(pullRequests.appliedState, "merged")),
        ),
      ),
    )
    .orderBy(asc(pullRequests.repoFullName), asc(pullRequests.number));
}

const RE_ARCHIVE_LIMIT = 500;

export async function listRecentlyClosedPullRequests(db: Db, since: Date) {
  return db
    .select({
      repoFullName: pullRequests.repoFullName,
      number: pullRequests.number,
      githubPrId: pullRequests.githubPrId,
      channelId: pullRequests.channelId,
    })
    .from(pullRequests)
    .where(
      and(
        inArray(pullRequests.currentState, ["closed", "merged"]),
        isNotNull(pullRequests.channelId),
        gte(pullRequests.sourceUpdatedAt, since),
      ),
    )
    .orderBy(desc(pullRequests.sourceUpdatedAt))
    .limit(RE_ARCHIVE_LIMIT);
}

export async function findAllByRepoHeadSha(
  db: Db,
  repoFullName: string,
  headSha: string,
): Promise<PrRow[]> {
  const rows = await db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.repoFullName, repoFullName), eq(pullRequests.headSha, headSha)));
  return rows as PrRow[];
}
