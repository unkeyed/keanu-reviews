import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, jobs, messages, pullRequestLifecycleClaims, pullRequests } from "#db";
import { MESSAGE_LEASE_MS, createSlackGateway } from "#slack";
import { createTestDb } from "../db/testDb.ts";
import { testContext } from "../testing/context.ts";
import { handlerDeps } from "../testing/deps.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { enqueueTestJob } from "../testing/queue.ts";
import { startBackground } from "./background.ts";

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = () => t.client.close();
});
afterEach(() => close());

/** The real gateway over a scripted Slack. `hold` leaves a method unanswered until released. */
function scriptedSlack() {
  const calls: string[] = [];
  const held = new Map<string, Promise<void>>();
  let seq = 0;
  const gateway = createSlackGateway("xoxb-test", {
    web: {
      async apiCall(method) {
        calls.push(method);
        await held.get(method);
        if (method === "conversations.create") return { ok: true, channel: { id: "C12345678" } };
        return { ok: true, ts: `${++seq}.1` };
      },
    },
  });
  const hold = (method: string) => {
    let release!: () => void;
    held.set(
      method,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return release;
  };
  return { gateway, calls, hold };
}

async function stopWhile(method: string, answerMs = 50) {
  const slack = scriptedSlack();
  const release = slack.hold(method);
  await enqueueTestJob(db, {
    deliveryId: "d1",
    event: "pull_request",
    action: "opened",
    raw: rawOpened(),
  });
  const ctx = testContext(db, new FakeSlackGateway());
  const deps = handlerDeps(db, new FakeSlackGateway(), { slack: slack.gateway });
  const background = startBackground({ ...ctx, deps });
  background.nudge();
  await waitUntil(() => slack.calls.includes(method));
  void background.stop();
  const result = await background.handBack({ answerMs, giveUpMs: 2_000 });
  return { slack, release, result };
}

// A frozen session holds its PR's in-process lane for good, so every test needs its own PR.
let prNumber = 0;
const rawOpened = () => ({
  action: "opened",
  repository: { full_name: "unkey/api" },
  installation: { id: 42 },
  pull_request: {
    number: ++prNumber,
    id: 7000 + prNumber,
    draft: false,
    merged: false,
    title: "Hand back",
    body: "",
    html_url: "https://github.com/unkey/api/pull/1",
    user: { id: 1, login: "oz", type: "User" },
    head: { sha: "abc", ref: "feature" },
    base: { ref: "main" },
    updated_at: "2026-12-01T00:00:00Z",
    requested_reviewers: [],
  },
});

async function waitUntil(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
}

const job = async () => (await db.select().from(jobs).where(eq(jobs.id, "d1")))[0];
const leases = () => db.select().from(pullRequestLifecycleClaims);

describe("handing work back at shutdown", () => {
  it("gives up the job with its attempt and the PR lease, and a late answer changes nothing", async () => {
    const { slack, release, result } = await stopWhile("conversations.create");

    expect(result).toEqual({ handedBack: 1, kept: 0 });
    expect(await job()).toMatchObject({ status: "pending", attempts: 0, claimedAt: null });
    expect(await leases()).toEqual([]);

    const before = slack.calls.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slack.calls).toHaveLength(before);
    expect((await db.select().from(pullRequests))[0]?.channelId).toBeNull();
  });

  it("keeps the message lease of a post Slack has not answered, and holds the job until it ends", async () => {
    const { result } = await stopWhile("chat.postMessage");

    expect(result).toEqual({ handedBack: 0, kept: 1 });
    expect(await leases()).toEqual([]);
    const [message] = await db.select().from(messages);
    expect(message?.status).toBe("sending");
    const row = await job();
    expect(row).toMatchObject({ status: "pending", attempts: 0 });
    expect(row?.availableAt.getTime()).toBeGreaterThanOrEqual(
      (message?.claimedAt?.getTime() ?? 0) + MESSAGE_LEASE_MS,
    );
  });

  it("keeps the PR and its job when an unanswered rename could undo newer state", async () => {
    const { result } = await stopWhile("conversations.rename");

    expect(result).toEqual({ handedBack: 0, kept: 1 });
    expect(await leases()).toHaveLength(1);
    expect(await job()).toMatchObject({ status: "processing", attempts: 1 });
  });

  it("records a post Slack answers in time before giving up the PR", async () => {
    const slack = scriptedSlack();
    const release = slack.hold("chat.postMessage");
    await enqueueTestJob(db, {
      deliveryId: "d1",
      event: "pull_request",
      action: "opened",
      raw: rawOpened(),
    });
    const deps = handlerDeps(db, new FakeSlackGateway(), { slack: slack.gateway });
    const background = startBackground({ ...testContext(db, new FakeSlackGateway()), deps });
    background.nudge();
    await waitUntil(() => slack.calls.includes("chat.postMessage"));
    void background.stop();
    const result = background.handBack({ answerMs: 2_000, giveUpMs: 4_000 });
    setTimeout(release, 50);

    expect(await result).toEqual({ handedBack: 1, kept: 0 });
    expect(await db.select().from(messages)).toMatchObject([{ status: "sent", slackTs: "2.1" }]);
    expect((await db.select().from(pullRequests))[0]?.rootMessageTs).toBe("2.1");
    expect(slack.calls).not.toContain("conversations.rename");
    expect(await job()).toMatchObject({ status: "pending", attempts: 0 });
  });
});
