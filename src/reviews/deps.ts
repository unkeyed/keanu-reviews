import type { CheckRef, CheckRunEvent } from "#events";
import type {
  CiReadinessFetcher,
  PrForShaFetcher,
  PullRequestFetcher,
  ReviewApprovalFetcher,
} from "#github";
import type { Clock } from "#lib";
import type { PrDeps, PrRow } from "#pr";
import type { ReminderWindow } from "./window.ts";

export interface WaitingCheck {
  jobId: string;
  run?: CheckRef;
}

/**
 * One PR's next listing of its commit's checks, kept as a queued job. While it is queued, every
 * event so far is sure to be followed by a listing, so an event that leaves other runs unfinished
 * needs none of its own.
 */
export interface Recheck {
  unfinished: CheckRef[];
  /** Changes with the row, so a slower worker cannot overwrite or cancel a newer re-check. */
  version: string;
}

export interface CheckJobs {
  /** Queued completions that one listing started after this call answers along with `ev`. */
  waiting(ev: CheckRunEvent): Promise<WaitingCheck[]>;
  finish(waiting: readonly WaitingCheck[]): Promise<void>;
  /**
   * Strike completed runs off the queued re-check and make it due within `RECHECK_AFTER_MS`.
   * Returns what it still waits for, or nothing when no re-check is queued.
   */
  settle(pr: PrRow, headSha: string, finished: readonly CheckRef[]): Promise<Recheck | undefined>;
  /** False when a re-check is running, or changed since `replacing` was read. */
  scheduleRecheck(
    pr: PrRow,
    headSha: string,
    unfinished: readonly CheckRef[],
    replacing: Recheck | undefined,
  ): Promise<boolean>;
  updateRunningRecheck(pr: PrRow, headSha: string, unfinished: readonly CheckRef[]): Promise<void>;
  cancelRecheck(pr: PrRow, headSha: string, seen: Recheck): Promise<void>;
  /**
   * True when no check is likely to register any more: the last event that could start one is over
   * a minute old, and the repo's checks never reported in the job history. False when unsure.
   */
  noneExpected(pr: Pick<PrRow, "repoFullName" | "number">): Promise<boolean>;
}

export interface ReviewDeps extends PrDeps {
  clock: Clock;
  fetchCiReadiness: CiReadinessFetcher;
  fetchPullRequest: PullRequestFetcher;
  fetchApprovalCount: ReviewApprovalFetcher;
  fetchPrForSha: PrForShaFetcher;
  checkJobs: CheckJobs;
  reminderHours: number;
  reminderWindow: ReminderWindow;
  suppressApprovals: number;
}
