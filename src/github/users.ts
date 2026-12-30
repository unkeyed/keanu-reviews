import type { CheckRef } from "#events";
import { ttlCache } from "#lib";
import type { InstallationAuth } from "./auth.ts";
import {
  type CiCheckRun,
  type CiReadiness,
  type PrForShaFetcher,
  classifyCiReadiness,
  unfinishedRuns,
} from "./ci.ts";
import {
  GithubApiError,
  type GithubRequestOptions,
  encodedRepoPath,
  githubGetJson,
} from "./http.ts";

export type GithubEmailFetcher = (login: string) => Promise<string | undefined>;

export type GithubUserFetcher = (
  login: string,
) => Promise<{ id: number; login: string } | undefined>;

export interface PullRequestMergeability {
  mergeableState: string;
  draft: boolean;
  requestedReviewers?: { id: number; login: string }[];
}

export type PullRequestFetcher = (
  repoFullName: string,
  number: number,
) => Promise<PullRequestMergeability | undefined>;

const EMAIL_CACHE_MS = 5 * 60_000;
const EMAIL_CACHE_ENTRIES = 5_000;

const PR_FOR_SHA_CACHE_MS = 60_000;
const PR_FOR_SHA_CACHE_ENTRIES = 1_000;

const PAGE_LIMIT = 10;

type GithubUserResponse = { id?: unknown; login?: unknown };
type GithubEmailResponse = { email?: unknown };

function invalidResponse(path: string): GithubApiError {
  return new GithubApiError("GitHub API returned an unexpected response shape", {
    kind: "invalid_response",
    url: `https://api.github.com${path}`,
  });
}

export function createGithubEmailFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): GithubEmailFetcher {
  const emails = ttlCache<string, string | undefined>({
    ttlMs: EMAIL_CACHE_MS,
    maxEntries: EMAIL_CACHE_ENTRIES,
  });
  return (login) =>
    emails.get(login.toLowerCase(), async () => {
      const path = `/users/${encodeURIComponent(login)}`;
      const body = await githubGetJson<GithubEmailResponse>(auth, installationId, path, options);
      if (body === undefined) return undefined;
      if (body.email === null) return undefined;
      if (typeof body.email !== "string") throw invalidResponse(path);
      return body.email;
    });
}

export function createGithubUserFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): GithubUserFetcher {
  return async (login: string) => {
    const path = `/users/${encodeURIComponent(login)}`;
    const body = await githubGetJson<GithubUserResponse>(auth, installationId, path, options);
    if (body === undefined) return undefined;
    if (!Number.isInteger(body.id) || typeof body.login !== "string" || body.login.length === 0) {
      throw invalidResponse(path);
    }
    return { id: body.id as number, login: body.login };
  };
}

export function createPullRequestFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): PullRequestFetcher {
  return async (repoFullName: string, number: number) => {
    const path = `/repos/${encodedRepoPath(repoFullName)}/pulls/${number}`;
    const body = await githubGetJson<{
      mergeable_state?: unknown;
      draft?: unknown;
      requested_reviewers?: unknown;
    }>(auth, installationId, path, options);
    if (body === undefined) return undefined;
    return {
      mergeableState: typeof body.mergeable_state === "string" ? body.mergeable_state : "unknown",
      draft: body.draft === true,
      requestedReviewers: requestedReviewersFrom(body.requested_reviewers),
    };
  };
}

export type ReviewApprovalFetcher = (
  repoFullName: string,
  number: number,
) => Promise<number | undefined>;

/**
 * Count current approvals via `GET /repos/{owner}/{repo}/pulls/{number}/reviews`
 * (read-only). Reviews are returned chronologically, so the last decision per
 * reviewer wins; COMMENTED/PENDING reviews don't change a reviewer's decision.
 * Used to suppress review reminders once a PR already has enough approvals.
 */
export function createReviewApprovalFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): ReviewApprovalFetcher {
  return async (repoFullName: string, number: number) => {
    const reviews = `/repos/${encodedRepoPath(repoFullName)}/pulls/${number}/reviews`;
    const latestByUser = new Map<number, string>();
    for (let page = 1; ; page++) {
      if (page > PAGE_LIMIT) {
        throw new GithubApiError(`GitHub reviews list exceeded ${PAGE_LIMIT} pages`, {
          kind: "invalid_response",
          url: `https://api.github.com${reviews}`,
        });
      }
      const path = `${reviews}?per_page=100&page=${page}`;
      const body = await githubGetJson<unknown>(auth, installationId, path, options);
      if (body === undefined) return undefined;
      if (!Array.isArray(body)) throw invalidResponse(path);
      for (const review of body) {
        if (typeof review !== "object" || review === null) continue;
        const userId = (review as { user?: { id?: unknown } }).user?.id;
        const state = (review as { state?: unknown }).state;
        if (!Number.isInteger(userId) || typeof state !== "string") continue;
        if (state === "COMMENTED" || state === "PENDING") continue;
        latestByUser.set(userId as number, state);
      }
      if (body.length < 100) break;
    }
    let approvals = 0;
    for (const state of latestByUser.values()) if (state === "APPROVED") approvals += 1;
    return approvals;
  };
}

function requestedReviewersFrom(value: unknown): { id: number; login: string }[] {
  if (!Array.isArray(value)) return [];
  const reviewers: { id: number; login: string }[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    const login = (entry as { login?: unknown }).login;
    if (!Number.isInteger(id) || typeof login !== "string" || login.length === 0) continue;
    reviewers.push({ id: id as number, login });
  }
  return reviewers;
}

export type CiReadinessFetcher = (
  repoFullName: string,
  sha: string,
  /** Told which runs a complete listing found unfinished; not called when the list was cut short. */
  onUnfinished?: (runs: CheckRef[]) => void,
) => Promise<CiReadiness>;

interface CheckRunList {
  total_count?: unknown;
  check_runs?: unknown;
}

async function listCheckRuns(
  load: (page: number) => Promise<{ total: number; items: CiCheckRun[] }>,
): Promise<{ items: CiCheckRun[]; truncated: boolean }> {
  const items: CiCheckRun[] = [];
  for (let page = 1; page <= PAGE_LIMIT; page++) {
    const body = await load(page);
    items.push(...body.items);
    if (items.length >= body.total || body.items.length === 0) return { items, truncated: false };
  }
  return { items, truncated: true };
}

function numberField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function createCiReadinessFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): CiReadinessFetcher {
  return async (repoFullName, sha, onUnfinished) => {
    const checkRuns = `/repos/${encodedRepoPath(repoFullName)}/commits/${encodeURIComponent(sha)}/check-runs`;
    const runs = await listCheckRuns(async (page) => {
      const path = `${checkRuns}?per_page=100&page=${page}`;
      const body = await githubGetJson<CheckRunList>(auth, installationId, path, options);
      if (body === undefined || !Array.isArray(body.check_runs)) throw invalidResponse(path);
      return {
        total: numberField(body.total_count),
        items: body.check_runs.map((entry) => {
          const run = typeof entry === "object" && entry !== null ? entry : {};
          const record = run as {
            id?: unknown;
            name?: unknown;
            status?: unknown;
            conclusion?: unknown;
            started_at?: unknown;
            completed_at?: unknown;
          };
          return {
            id: Number.isInteger(record.id) ? (record.id as number) : undefined,
            name: stringField(record.name),
            status: stringField(record.status) ?? "",
            conclusion: stringField(record.conclusion),
            startedAt: stringField(record.started_at),
            completedAt: stringField(record.completed_at),
          };
        }),
      };
    });
    if (runs.truncated) return "pending";
    onUnfinished?.(unfinishedRuns(runs.items));
    return classifyCiReadiness(runs.items);
  };
}

/**
 * Open PRs whose head is this commit. GitHub also lists the merged PR behind a
 * commit on main and open PRs that merely contain it; CI there is not theirs.
 *
 * An empty answer is cached too. A PR opened after it still gets its alert: its
 * own event stores the head before reading CI, so it sees the finished check.
 */
export function createPrForShaFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): PrForShaFetcher {
  const lookups = ttlCache<string, number[]>({
    ttlMs: PR_FOR_SHA_CACHE_MS,
    maxEntries: PR_FOR_SHA_CACHE_ENTRIES,
  });
  return (repoFullName: string, sha: string) => {
    const path = `/repos/${encodedRepoPath(repoFullName)}/commits/${encodeURIComponent(sha)}/pulls`;
    return lookups.get(path, async () => {
      const body = await githubGetJson<unknown>(auth, installationId, path, options);
      if (body === undefined) return [];
      if (!Array.isArray(body)) throw invalidResponse(path);

      const numbers: number[] = [];
      for (const entry of body) {
        const pullRequest = entry as {
          number?: unknown;
          state?: unknown;
          head?: { sha?: unknown } | null;
        } | null;
        const headSha = pullRequest?.head?.sha;
        if (
          !Number.isInteger(pullRequest?.number) ||
          typeof pullRequest?.state !== "string" ||
          typeof headSha !== "string"
        ) {
          throw invalidResponse(path);
        }
        if (pullRequest.state === "open" && headSha === sha) {
          numbers.push(pullRequest.number as number);
        }
      }
      return numbers;
    });
  };
}
