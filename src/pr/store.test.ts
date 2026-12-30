import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { useTestDb } from "../db/testDb.ts";
import {
  PULL_REQUEST_LIFECYCLE_LEASE_MS,
  type PullRequestLifecycleClaim,
  claimPullRequestLifecycle,
  pullRequestLifecycleClaimedAt,
  releasePullRequestLifecycle,
} from "./store.ts";

const PR = 999;
const T0 = new Date("2026-08-11T12:00:00Z");
const EXPIRED = new Date(T0.getTime() + PULL_REQUEST_LIFECYCLE_LEASE_MS);

let db: Db;
let client: PGlite;

useTestDb((database) => {
  db = database;
  client = (database as unknown as { $client: PGlite }).$client;
});
afterEach(() => vi.restoreAllMocks());

const failure = (code: string) => Object.assign(new Error(`write ${code}`), { code });

/** Loses the connection at the nth statement from now: before it runs, or after it with the reply lost. */
function loseConnection(nth: number, when: "before" | "after") {
  const query = client.query.bind(client);
  let count = 0;
  return vi.spyOn(client, "query").mockImplementation(async (...args) => {
    const hit = ++count === nth;
    if (hit && when === "before") throw failure("CONNECTION_CLOSED");
    const result = await query(...args);
    if (hit) throw failure("CONNECTION_CLOSED");
    return result as never;
  });
}

async function claimAt(now: Date): Promise<PullRequestLifecycleClaim> {
  const claim = await claimPullRequestLifecycle(db, PR, { now });
  if (!claim) throw new Error("expected to claim the PR");
  return claim;
}

describe.each(["before", "after"] as const)("connection lost %s the statement runs", (when) => {
  it("claims a free PR", async () => {
    loseConnection(1, when);
    const claim = await claimAt(T0);
    expect(claim).toMatchObject({ githubPrId: PR, claimedAt: T0 });
    expect(await releasePullRequestLifecycle(db, claim)).toBe(true);
  });

  it("takes over an expired lease", async () => {
    await claimAt(T0);
    loseConnection(2, when);
    expect(await claimAt(EXPIRED)).toMatchObject({ claimedAt: EXPIRED });
  });

  it.each([1, 2])("never takes a lease another holder has (statement %i)", async (nth) => {
    const holder = await claimAt(T0);
    loseConnection(nth, when);
    const now = new Date(EXPIRED.getTime() - 1);
    expect(await claimPullRequestLifecycle(db, PR, { now })).toBeUndefined();
    expect(await pullRequestLifecycleClaimedAt(db, PR)).toEqual(T0);
    expect(await releasePullRequestLifecycle(db, holder)).toBe(true);
  });

  it("releases the lease", async () => {
    const claim = await claimAt(T0);
    loseConnection(1, when);
    expect(await releasePullRequestLifecycle(db, claim)).toBe(true);
    expect(await pullRequestLifecycleClaimedAt(db, PR)).toBeUndefined();
  });

  it("does not release a lease someone else took over", async () => {
    const old = await claimAt(T0);
    await claimAt(EXPIRED);
    loseConnection(1, when);
    await releasePullRequestLifecycle(db, old);
    expect(await pullRequestLifecycleClaimedAt(db, PR)).toEqual(EXPIRED);
  });
});

it("outlasts a short outage, then gives up", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout"] });
  try {
    const claim = await claimAt(T0);
    const up = client.query.bind(client);
    const query = vi.spyOn(client, "query").mockRejectedValue(failure("ECONNREFUSED"));
    const release = releasePullRequestLifecycle(db, claim);
    await vi.advanceTimersByTimeAsync(5_000);
    query.mockImplementation(up);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await release).toBe(true);

    query.mockRejectedValue(failure("ECONNREFUSED"));
    const failed = expect(claimPullRequestLifecycle(db, PR)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
  } finally {
    vi.useRealTimers();
  }
});

it("does not repeat a claim that failed for any other reason", async () => {
  const query = vi.spyOn(client, "query").mockRejectedValue(failure("23505"));
  await expect(claimPullRequestLifecycle(db, PR)).rejects.toThrow();
  expect(query).toHaveBeenCalledOnce();
});
