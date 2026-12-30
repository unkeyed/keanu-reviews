import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HandlerDeps, createDispatcher } from "#app";
import { type JobRow, jobs } from "#db";
import { createCiReadinessFetcher } from "#github";
import { createLogger } from "#lib";
import { createWorker, enqueueDeliveryJob } from "#queue";
import type { Db } from "../db/client.ts";
import { createTestDb } from "../db/testDb.ts";
import type { PrRow } from "../pr/store.ts";
import { applyPullRequestSource, setChannel } from "../pr/store.ts";
import { handlerDeps } from "../testing/deps.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { drainQueue, tick } from "../testing/queue.ts";

interface Run {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
}

const REPO = "unkey/api";
const SHA = "sha-1";
const logger = createLogger("error");

let db: Db;
let close: () => Promise<void>;
let slack: FakeSlackGateway;
let pr: PrRow;
let github: Map<number, Run>;
/** What GitHub's list still shows for runs whose completion it has not caught up with. */
let stale: Map<number, Run>;
let listings: number;
/** Runs beyond the pages the app reads. */
let unread: number;
let reviewers: { id: number; login: string }[];
let githubDown: boolean;
let deliveries: number;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = () => t.client.close();
  slack = new FakeSlackGateway();
  github = new Map();
  stale = new Map();
  listings = 0;
  unread = 0;
  reviewers = [{ id: 7, login: "flo" }];
  githubDown = false;
  deliveries = 0;
  pr = await seedPr(1);
});
afterEach(() => close());

async function seedPr(number: number): Promise<PrRow> {
  const { row } = await applyPullRequestSource(db, {
    repoFullName: REPO,
    number,
    githubPrId: number,
    currentState: "pr",
    headSha: SHA,
  });
  await setChannel(db, row.id, `C${number}`, "ts-root");
  return row;
}

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function start(id: number, name = `check-${id}`, minute = 0): void {
  github.set(id, {
    id,
    name,
    status: "in_progress",
    conclusion: null,
    started_at: at(minute),
    completed_at: null,
  });
}

/** GitHub finishes the run; the webhook is sent separately, or never. */
function finish(id: number, conclusion = "success", minute = id): void {
  const run = github.get(id) as Run;
  github.set(id, { ...run, status: "completed", conclusion, completed_at: at(minute) });
}

/** GitHub finishes the run and sends its webhook, but its list still shows the run unfinished. */
function finishUnlisted(id: number): void {
  stale.set(id, github.get(id) as Run);
  finish(id);
}

async function webhook(id: number, prNumbers = [1], sha = SHA): Promise<string> {
  const deliveryId = `d-${++deliveries}`;
  await enqueueDeliveryJob(db, {
    deliveryId,
    event: "check_run",
    action: "completed",
    raw: {
      action: "completed",
      repository: { full_name: REPO },
      check_run: {
        ...github.get(id),
        head_sha: sha,
        pull_requests: prNumbers.map((number) => ({ number })),
      },
    },
  });
  return deliveryId;
}

const deps = (over: Partial<HandlerDeps> = {}) =>
  handlerDeps(db, slack, {
    logger,
    fetchCiReadiness: createCiReadinessFetcher(
      { getToken: async () => "t", invalidate() {} } as never,
      "1",
      {
        fetch: (async () => {
          if (githubDown) throw new Error("GitHub is down");
          listings += 1;
          const runs = [...github.values()].map((run) => stale.get(run.id) ?? run);
          return Response.json({ total_count: runs.length + unread, check_runs: runs });
        }) as typeof fetch,
      },
    ),
    fetchPullRequest: async () => ({
      mergeableState: "blocked",
      draft: false,
      requestedReviewers: reviewers,
    }),
    ...over,
  });

const worker = (over: Partial<HandlerDeps> = {}) =>
  createWorker(db, logger, createDispatcher(deps(over)));

const rechecks = () => db.select().from(jobs).where(eq(jobs.action, "recheck"));
const recheck = async () => (await rechecks())[0] as JobRow;
const job = async (id: string) =>
  (await db.select().from(jobs).where(eq(jobs.id, id)))[0] as JobRow;
const secondsUntil = (row: JobRow) => (row.availableAt.getTime() - Date.now()) / 1000;
const pass = (seconds: number) =>
  db
    .update(jobs)
    .set({ availableAt: sql`${jobs.availableAt} - ${seconds} * interval '1 second'` })
    .where(eq(jobs.status, "pending"));
const alerts = () => slack.messages.length;

describe("a storm of check runs on one commit", () => {
  it("lists the checks once while others are unfinished, and again for the last one", async () => {
    for (const id of [1, 2, 3, 4]) start(id);
    const w = worker();
    for (const id of [1, 2, 3]) {
      finish(id);
      await webhook(id);
      await drainQueue(w);
    }
    expect(listings).toBe(1);
    expect(alerts()).toBe(0);

    finish(4);
    await webhook(4);
    await drainQueue(w);
    expect(listings).toBe(2);
    expect(alerts()).toBe(1);
  });

  it("answers every queued completion of the commit with one listing", async () => {
    const ids = [1, 2, 3, 4, 5];
    for (const id of ids) start(id);
    for (const id of ids) finish(id);
    const queued: string[] = [];
    for (const id of ids) queued.push(await webhook(id));
    expect(await drainQueue(worker())).toBe(1);
    expect(listings).toBe(1);
    expect(alerts()).toBe(1);
    for (const id of queued) expect(await job(id)).toMatchObject({ status: "done", raw: null });
  });

  it("leaves queued completions of other PRs and commits alone", async () => {
    await seedPr(2);
    start(1);
    finish(1);
    await webhook(1);
    const others = [await webhook(1, [2]), await webhook(1, [1, 2]), await webhook(1, [1], "old")];
    await tick(worker());
    for (const id of others) expect((await job(id)).status).toBe("pending");
  });

  it("keeps every queued completion, with its own retries, when the listing fails", async () => {
    for (const id of [1, 2]) start(id);
    for (const id of [1, 2]) finish(id);
    const first = await webhook(1);
    const second = await webhook(2);
    githubDown = true;
    const w = worker();
    await tick(w);
    expect(await job(first)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await job(second)).toMatchObject({ status: "pending", attempts: 0 });
    githubDown = false;
    await pass(5);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("does not finish other completions once its own job was aborted", async () => {
    start(1);
    finish(1);
    const first = await webhook(1);
    const second = await webhook(1);
    const controller = new AbortController();
    const dispatch = createDispatcher(
      deps({
        fetchPullRequest: async () => {
          controller.abort(new Error("job lease lost to another worker"));
          return { mergeableState: "blocked", draft: false, requestedReviewers: [] };
        },
      }),
    );
    const claimed = await job(first);
    await db.update(jobs).set({ status: "processing" }).where(eq(jobs.id, first));
    await expect(dispatch(claimed, controller.signal)).rejects.toThrow("lease lost");
    expect((await job(second)).status).toBe("pending");
  });

  it("waits for the latest run of a check, not the one it replaced", async () => {
    start(1, "test", 0);
    start(2, "test", 1);
    start(3, "lint", 0);
    start(4, "build", 0);
    const w = worker();
    finish(3);
    await webhook(3);
    await drainQueue(w);
    expect((await recheck()).raw).toMatchObject({
      unfinished: [
        { id: 2, name: "test" },
        { id: 4, name: "build" },
      ],
    });

    // Run 2 is replaced in turn, so only the newer run 5 ever completes.
    start(5, "test", 5);
    finish(5, "success", 6);
    await webhook(5);
    finish(4);
    await webhook(4);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("alerts at once though a fork's completions, which have no PR lane, overlapped", async () => {
    for (const id of [1, 2, 3]) start(id);
    const { checkJobs, fetchCiReadiness } = deps();
    let settled = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = worker({
      fetchCiReadiness: async (...args) => {
        const readiness = await fetchCiReadiness(...args);
        await held;
        return readiness;
      },
      checkJobs: {
        ...checkJobs,
        settle: async (...args) => {
          const queued = await checkJobs.settle(...args);
          settled += 1;
          return queued;
        },
      },
    });
    finish(1);
    await webhook(1, []);
    const first = await w.claim();
    await vi.waitFor(() => expect(listings).toBe(1));
    // Its listing says run 2 is unfinished. Run 2 reports before that listing is saved.
    finish(2);
    await webhook(2, []);
    const second = await w.claim();
    await vi.waitFor(() => expect(settled).toBe(2));
    release();
    await Promise.all([first?.settled, second?.settled]);

    finish(3);
    await webhook(3, []);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("finds a review request whose webhook was lost, though no alert was ever held", async () => {
    reviewers = [];
    start(1);
    finish(1);
    const w = worker();
    await webhook(1);
    await drainQueue(w);
    expect(alerts()).toBe(0);
    reviewers = [{ id: 7, login: "flo" }];
    await webhook(1);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });
});

describe("the queued re-check", () => {
  it("sends the alert within a minute when the last completion's webhook is lost", async () => {
    for (const id of [1, 2, 3]) start(id);
    const w = worker();
    finish(1);
    await webhook(1);
    await drainQueue(w);
    finish(3); // lost
    finish(2);
    await webhook(2);
    await drainQueue(w);
    expect(alerts()).toBe(0);
    expect(secondsUntil(await recheck())).toBeLessThanOrEqual(60);

    await pass(60);
    await drainQueue(worker()); // a fresh process: nothing is remembered in memory
    expect(alerts()).toBe(1);
    expect((await recheck()).status).toBe("done");
  });

  it("is cancelled once nothing is unfinished", async () => {
    for (const id of [1, 2]) start(id);
    const w = worker();
    for (const id of [1, 2]) {
      finish(id, "failure");
      await webhook(id);
      await drainQueue(w);
      expect((await recheck()).status).toBe(id === 1 ? "pending" : "done");
    }
    expect(await rechecks()).toHaveLength(1);
  });

  it("is not pushed back by a steady stream of completions", async () => {
    for (const id of [1, 2, 3, 4]) start(id);
    const w = worker();
    for (const id of [1, 2, 3]) {
      finish(id);
      await webhook(id);
      await drainQueue(w);
      await pass(15);
    }
    expect(secondsUntil(await recheck())).toBeLessThanOrEqual(15);
  });

  it("comes back later and later while a check stays unfinished, then gives up", async () => {
    for (const id of [1, 2]) start(id);
    const w = worker();
    finish(1);
    await webhook(1);
    await drainQueue(w);
    const waits: number[] = [];
    for (;;) {
      const next = await recheck();
      if (next.status !== "pending") break;
      waits.push(Math.round(secondsUntil(next)));
      await pass(300);
      await drainQueue(w);
    }
    expect(waits).toEqual([60, 120, 240, 300, 300, 300]);
    expect((await recheck()).status).toBe("done");

    // The next completion still finds it, and a re-check starts afresh for whatever is left.
    start(3);
    finish(2);
    await webhook(2);
    await drainQueue(w);
    expect(await recheck()).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("does not stand in for a listing while it is already running", async () => {
    for (const id of [1, 2, 3]) start(id);
    const w = worker();
    finish(1);
    await webhook(1);
    await drainQueue(w);
    // Its listing may have started before the next completion, so it cannot cover it.
    await db
      .update(jobs)
      .set({ status: "processing", claimedAt: new Date(), lanes: [] })
      .where(eq(jobs.action, "recheck"));
    finish(2);
    await webhook(2);
    await drainQueue(w);
    expect(listings).toBe(2);
  });

  it("cannot be cancelled or overwritten by a worker holding an older version", async () => {
    const { checkJobs } = deps();
    expect(await checkJobs.scheduleRecheck(pr, SHA, [{ id: 1 }, { id: 2 }], undefined)).toBe(true);
    const old = await checkJobs.settle(pr, SHA, []);
    if (!old) throw new Error("no re-check was queued");
    await checkJobs.settle(pr, SHA, [{ id: 1 }]);

    await checkJobs.cancelRecheck(pr, SHA, old);
    expect(await checkJobs.scheduleRecheck(pr, SHA, [{ id: 1 }], old)).toBe(false);
    expect(await checkJobs.scheduleRecheck(pr, SHA, [{ id: 1 }], undefined)).toBe(false);
    expect((await checkJobs.settle(pr, SHA, []))?.unfinished).toEqual([{ id: 2 }]);
  });

  it("remembers a bounded number of unfinished runs", async () => {
    const { checkJobs } = deps();
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1 }));
    await checkJobs.scheduleRecheck(pr, SHA, many, undefined);
    expect((await checkJobs.settle(pr, SHA, []))?.unfinished).toHaveLength(200);
  });
});

describe("a completion GitHub's list does not show yet", () => {
  it("is looked for twice within seconds and after a minute, and alerts only once it is listed", async () => {
    start(1);
    finishUnlisted(1);
    const id = await webhook(1);
    const w = worker();
    await drainQueue(w);
    expect(Math.round(secondsUntil(await job(id)))).toBe(2);
    expect(Math.round(secondsUntil(await recheck()))).toBe(60);

    await pass(2);
    await drainQueue(w);
    expect(listings).toBe(2);
    expect(Math.round(secondsUntil(await job(id)))).toBe(6);
    expect(Math.round(secondsUntil(await recheck()))).toBe(58);

    await pass(6);
    await drainQueue(w);
    expect(listings).toBe(3);
    expect((await job(id)).status).toBe("done");
    expect(await recheck()).toMatchObject({ status: "pending", attempts: 0 });
    expect(Math.round(secondsUntil(await recheck()))).toBe(52);
    expect(alerts()).toBe(0);

    stale.clear();
    await pass(52);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("leaves the re-check's own waits and last look as they were if it is never listed", async () => {
    start(1);
    finishUnlisted(1);
    await webhook(1);
    const w = worker();
    await drainQueue(w);
    for (const seconds of [2, 6]) {
      await pass(seconds);
      await drainQueue(w);
    }
    const waits: number[] = [];
    for (;;) {
      const next = await recheck();
      if (next.status !== "pending") break;
      waits.push(Math.round(secondsUntil(next)));
      await pass(300);
      await drainQueue(w);
    }
    expect(waits).toEqual([52, 120, 240, 300, 300, 300]);
    expect(listings).toBe(9);
    expect(alerts()).toBe(0);
  });

  it("is found by a fresh process, and alerts once", async () => {
    start(1);
    finishUnlisted(1);
    await webhook(1);
    await drainQueue(worker());
    stale.clear();
    await pass(2);
    const [a, b] = [worker(), worker()];
    await Promise.all([drainQueue(a), drainQueue(b)]);
    await pass(60);
    await drainQueue(a);
    expect(alerts()).toBe(1);
    expect((await recheck()).status).toBe("done");
  });

  it("costs no extra look while another check is really running", async () => {
    for (const id of [1, 2]) start(id);
    finishUnlisted(1);
    const id = await webhook(1);
    const w = worker();
    await drainQueue(w);
    expect((await job(id)).status).toBe("done");
    await pass(30);
    await drainQueue(w);
    expect(listings).toBe(1);
  });

  it("counts the completions that needed no listing of their own", async () => {
    for (const id of [1, 2, 3]) start(id);
    const w = worker();
    const ids: string[] = [];
    for (const id of [1, 2, 3]) {
      finishUnlisted(id);
      ids.push(await webhook(id));
      await drainQueue(w);
    }
    expect(listings).toBe(2);
    stale.clear();
    await pass(2);
    await drainQueue(w);
    expect(listings).toBe(3);
    expect(alerts()).toBe(1);
    for (const id of ids) expect((await job(id)).status).toBe("done");
  });

  it("is looked for once for a whole batch of completions", async () => {
    const all = [1, 2, 3, 4, 5];
    for (const id of all) start(id);
    for (const id of all) finishUnlisted(id);
    for (const id of all) await webhook(id);
    const w = worker();
    await drainQueue(w);
    expect(listings).toBe(1);
    await pass(2);
    await drainQueue(w);
    expect(listings).toBe(2);
    stale.clear();
    await pass(6);
    await drainQueue(w);
    expect(listings).toBe(3);
    expect(alerts()).toBe(1);
  });

  it("stops looking when the check was started again meanwhile", async () => {
    start(1, "test", 0);
    finishUnlisted(1);
    const id = await webhook(1);
    const w = worker();
    await drainQueue(w);
    stale.clear();
    start(2, "test", 5);
    await pass(2);
    await drainQueue(w);
    expect((await job(id)).status).toBe("done");
    expect((await recheck()).raw).toMatchObject({ unfinished: [{ id: 2 }] });
    expect(alerts()).toBe(0);

    finish(2, "success", 6);
    await webhook(2);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("is looked for when a failed run of the same check looks newer than the one that passed", async () => {
    start(1, "test", 1);
    start(2, "test", 0);
    finish(1, "failure", 5);
    finishUnlisted(2);
    github.set(2, { ...(github.get(2) as Run), completed_at: at(6) });
    await webhook(2);
    const w = worker();
    await drainQueue(w);
    expect(alerts()).toBe(0);
    stale.clear();
    await pass(2);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("is not looked for when the list was cut short", async () => {
    start(1);
    finishUnlisted(1);
    unread = 5_000;
    const id = await webhook(1);
    await drainQueue(worker());
    expect((await job(id)).status).toBe("done");
    expect(await rechecks()).toHaveLength(0);
  });

  it("is looked for though a fork's completions overlapped and one saved an older list", async () => {
    for (const id of [1, 2]) start(id);
    const { checkJobs, fetchCiReadiness } = deps();
    let settled = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = worker({
      fetchCiReadiness: async (...args) => {
        const readiness = await fetchCiReadiness(...args);
        await held;
        return readiness;
      },
      checkJobs: {
        ...checkJobs,
        settle: async (...args) => {
          const queued = await checkJobs.settle(...args);
          settled += 1;
          return queued;
        },
      },
    });
    finishUnlisted(1);
    await webhook(1, []);
    const first = await w.claim();
    await vi.waitFor(() => expect(listings).toBe(1));
    finishUnlisted(2);
    await webhook(2, []);
    const second = await w.claim();
    await vi.waitFor(() => expect(settled).toBe(2));
    release();
    await Promise.all([first?.settled, second?.settled]);

    stale.clear();
    await pass(2);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("reads a re-check queued by a version that kept no reported runs", async () => {
    for (const id of [1, 2]) start(id);
    const w = worker();
    finish(1);
    await webhook(1);
    await drainQueue(w);
    await db
      .update(jobs)
      .set({ raw: sql`${jobs.raw} - 'reported'` })
      .where(eq(jobs.action, "recheck"));
    finish(2);
    await webhook(2);
    await drainQueue(w);
    expect(alerts()).toBe(1);
  });

  it("remembers a bounded number of reported runs", async () => {
    const { checkJobs } = deps();
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1 }));
    await checkJobs.scheduleRecheck(pr, SHA, [], undefined, many);
    expect((await checkJobs.settle(pr, SHA, []))?.reported).toHaveLength(200);
  });
});
