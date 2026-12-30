import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HandlerDeps, createDispatcher } from "#app";
import { createLogger } from "#lib";
import { createCheckJobs, createWorker } from "#queue";
import type { Db } from "../db/client.ts";
import { jobs } from "../db/schema.ts";
import { useTestDb } from "../db/testDb.ts";
import { releaseJob } from "../queue/store.ts";
import { handlerDeps } from "../testing/deps.ts";
import type { PullRequestPayload } from "../testing/events.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { drainQueue, enqueueTestJob } from "../testing/queue.ts";

let db: Db;
let slack: FakeSlackGateway;

useTestDb((database) => {
  db = database;
});
beforeEach(() => {
  slack = new FakeSlackGateway();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const flo = { id: 7, login: "flo" };
const kim = { id: 9, login: "kim" };
const max = { id: 11, login: "max" };

const pull = (
  action: string,
  head = "sha-1",
  over: Partial<PullRequestPayload> = {},
): PullRequestPayload => ({
  action,
  repository: { full_name: "Unkey/api" },
  pull_request: {
    number: 1,
    id: 1,
    title: "Review me",
    html_url: "https://github.com/Unkey/api/pull/1",
    user: { login: "oz", id: 100 },
    head: { sha: head },
    updated_at: "2026-08-11T12:00:00Z",
  },
  ...over,
});
const request = (reviewer = flo, head = "sha-1") =>
  pull("review_requested", head, { requested_reviewer: reviewer });

let deliveries = 0;
const send = (raw: PullRequestPayload) =>
  enqueueTestJob(db, {
    deliveryId: `d-${String(++deliveries).padStart(4, "0")}`,
    event: "pull_request",
    action: raw.action,
    raw,
  });

const run = (over: Partial<HandlerDeps> = {}) => {
  const deps = handlerDeps(db, slack, { fetchCiReadiness: async () => "absent", ...over });
  return drainQueue(createWorker(db, createLogger("error"), createDispatcher(deps)));
};

const age = (seconds: number) =>
  db.update(jobs).set({ createdAt: sql`now() - ${seconds} * interval '1 second'` });

/** A PR whose channel exists and whose last push arrived `seconds` ago. */
const pushed = async (seconds: number, head = "sha-1") => {
  await send(pull("opened", head));
  await run();
  await age(seconds);
};

const alerted = () =>
  slack.messages.flatMap((m) => /Review requested from (\w+)/.exec(m.text)?.[1] ?? []);

const checkRun = (id: string, repo: string) =>
  db.insert(jobs).values({
    id,
    deliveryId: id,
    event: "check_run",
    status: "done",
    lanes: [`${repo}#2`],
  });

describe("a review requested on a commit without checks", () => {
  it("alerts every reviewer at once when the last push is over a minute old", async () => {
    await pushed(61);
    for (const reviewer of [flo, kim, max]) await send(request(reviewer));
    await run();
    expect(alerted()).toEqual(["flo", "kim", "max"]);
  });

  it("waits when the last push is under a minute old", async () => {
    await pushed(55);
    await send(request());
    await run();
    expect(alerted()).toEqual([]);
  });

  it.each(["opened", "reopened", "synchronize", "ready_for_review", "labeled"])(
    "waits when an old PR was %s just now",
    async (action) => {
      await pushed(600);
      await send(pull(action));
      await run();
      await send(request());
      await run();
      expect(alerted()).toEqual([]);
    },
  );

  it("measures the push by the database clock", async () => {
    await pushed(30);
    const pr = { repoFullName: "Unkey/api", number: 1 };
    expect(await createCheckJobs(db).noneExpected(pr)).toBe(false);
    // The test database reads the time from Date.now(), so this moves its clock alone.
    const later = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await createCheckJobs(db).noneExpected(pr)).toBe(true);
  });

  it("waits when the job history no longer has the push", async () => {
    await pushed(600);
    await db.delete(jobs);
    await send(request());
    await run();
    expect(alerted()).toEqual([]);
  });

  it("waits when the request brings a head whose push event is late or lost", async () => {
    await pushed(600);
    await send(request(flo, "sha-2"));
    await run();
    expect(alerted()).toEqual([]);
  });

  it("waits for every reviewer when the first request brought the new head", async () => {
    await pushed(600);
    await send(request(flo, "sha-2"));
    await run();
    await send(request(kim, "sha-2"));
    await run();
    expect(alerted()).toEqual([]);
  });

  it("waits when a request that brought the new head runs again after a handoff", async () => {
    await pushed(600);
    const { id } = await send(request(flo, "sha-2"));
    let reads = 0;
    await run({
      fetchCiReadiness: async () => {
        if (++reads === 1) {
          const [claimed] = await db.select().from(jobs).where(eq(jobs.id, id));
          if (claimed) await releaseJob(db, claimed);
        }
        return "absent";
      },
    });
    expect(reads).toBe(2);
    expect(alerted()).toEqual([]);
  });

  it("waits when an earlier attempt failed after storing the new head", async () => {
    await pushed(600);
    await send(request(flo, "sha-2"));
    await run({
      fetchCiReadiness: async () => {
        throw new Error("GitHub 502");
      },
    });
    await db.update(jobs).set({ availableAt: new Date() });
    await run();
    expect(alerted()).toEqual([]);
  });

  it("waits in a repo whose checks have reported before", async () => {
    await pushed(600);
    await checkRun("c-1", "unkey/api");
    await send(request());
    await run();
    expect(alerted()).toEqual([]);
  });

  it("does not count another repo's checks", async () => {
    await pushed(600);
    await checkRun("c-1", "unkey/api-docs");
    await send(request());
    await run();
    expect(alerted()).toEqual(["flo"]);
  });

  it.each(["ready_for_review", "synchronize"])("still waits on %s", async (action) => {
    await pushed(600);
    const raw = pull(action);
    raw.pull_request.requested_reviewers = [flo];
    raw.pull_request.updated_at = "2026-08-11T12:00:01Z";
    await send(raw);
    await age(600);
    await run();
    expect(alerted()).toEqual([]);
  });

  it("waits when the job history cannot be read", async () => {
    await pushed(600);
    await send(request());
    const noneExpected = async () => {
      throw new Error("statement timeout");
    };
    await run({ checkJobs: { ...createCheckJobs(db), noneExpected } });
    expect(alerted()).toEqual([]);
    const [job] = await db.select().from(jobs).where(eq(jobs.status, "pending"));
    expect(job?.attempts).toBe(1);
  });
});
