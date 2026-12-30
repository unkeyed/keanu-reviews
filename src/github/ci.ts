import type { CheckRef } from "#events";

export type CiReadiness = "passing" | "failing" | "pending" | "absent";

export interface CiCheckRun {
  id?: number;
  name?: string | null;
  status: string;
  conclusion: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

const HARD_FAIL = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

export type PrForShaFetcher = (repoFullName: string, sha: string) => Promise<number[]>;

function runTime(run: CiCheckRun): number {
  const raw = run.completedAt ?? run.startedAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function latestRuns(runs: CiCheckRun[]): CiCheckRun[] {
  const byName = new Map<string, CiCheckRun>();
  const unnamed: CiCheckRun[] = [];
  for (const run of runs) {
    const name = run.name?.trim();
    if (!name) {
      unnamed.push(run);
      continue;
    }
    const previous = byName.get(name);
    if (!previous || runTime(run) >= runTime(previous)) byName.set(name, run);
  }
  return [...byName.values(), ...unnamed];
}

const isUnfinished = (run: CiCheckRun) => run.status !== "completed" || run.conclusion === null;

export interface UnfinishedRuns {
  /** What the commit still waits for: only the latest run of each check counts. */
  latest: CheckRef[];
  /** Unfinished too, but another run of the same check looks newer. */
  superseded: CheckRef[];
}

export function unfinishedRuns(runs: CiCheckRun[]): UnfinishedRuns {
  const latest = new Set(latestRuns(runs));
  const refs = (isLatest: boolean) =>
    runs.flatMap((run) =>
      latest.has(run) === isLatest && isUnfinished(run) && run.id !== undefined
        ? [{ id: run.id, name: run.name?.trim() || undefined }]
        : [],
    );
  return { latest: refs(true), superseded: refs(false) };
}

export function classifyCiReadiness(runs: CiCheckRun[]): CiReadiness {
  const latest = latestRuns(runs);
  if (latest.length === 0) return "absent";
  if (latest.some(isUnfinished)) return "pending";
  if (latest.some((run) => run.conclusion !== null && HARD_FAIL.has(run.conclusion))) {
    return "failing";
  }
  if (latest.every((run) => run.conclusion === "cancelled")) return "failing";
  return "passing";
}
