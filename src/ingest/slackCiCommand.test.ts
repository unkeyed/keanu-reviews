import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDispatcher } from "#app";
import { upsertIdentity } from "#identity";
import { createLogger } from "#lib";
import type { Db } from "../db/client.ts";
import { type JobRow, jobs } from "../db/schema.ts";
import { createTestDb } from "../db/testDb.ts";
import type { RepositoryDispatch } from "../github/dispatches.ts";
import { handlerDeps } from "../testing/deps.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { SLACK_CI_COMMAND_PATH, createSlackCiCommandRoute } from "./slackCiCommand.ts";

const SIGNING_SECRET = "signing_secret";
const TEAM_ID = "T123";
const TS = String(Math.floor(Date.now() / 1000));
const NOW = Number(TS) * 1000;
const sign = (body: string): string =>
  `v0=${createHmac("sha256", SIGNING_SECRET).update(`v0:${TS}:${body}`, "utf8").digest("hex")}`;

let db: Db;
let close: () => Promise<void>;
let slack: FakeSlackGateway;
let nudge: ReturnType<typeof vi.fn<() => void>>;
let dispatched: RepositoryDispatch[];

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = () => t.client.close();
  slack = new FakeSlackGateway();
  nudge = vi.fn<() => void>();
  dispatched = [];
});
afterEach(() => close());

const deps = () =>
  handlerDeps(db, slack, {
    ciCommands: {
      repos: new Set(["unkeyed/unkey"]),
      dispatch: async (d) => {
        dispatched.push(d);
      },
      fetchWriteAccess: async () => true,
      fetchSnapshot: async () => ({
        snapshot: {
          repo: "unkeyed/unkey",
          number: 8972,
          githubPrId: 999,
          title: "Draft work",
          url: "https://github.com/unkeyed/unkey/pull/8972",
          author: { id: 100, login: "oz", isBot: false },
          draft: true,
          headSha: "sha1",
          headRef: "oz/draft",
          baseRef: "main",
          updatedAt: "2026-11-30T12:00:00Z",
          requestedReviewers: [],
          state: "open",
          merged: false,
          headRepo: "unkeyed/unkey",
        },
      }),
    },
  });

const live = new AbortController().signal;

async function openPrChannel(repo = "unkeyed/unkey"): Promise<string> {
  const createdAt = new Date("2026-11-30T12:00:01Z");
  await createDispatcher(deps())(
    {
      id: "pr-delivery",
      deliveryId: "pr-delivery",
      event: "pull_request",
      action: "opened",
      raw: {
        action: "opened",
        repository: { full_name: repo },
        pull_request: {
          number: 8972,
          id: 999,
          draft: true,
          title: "Draft work",
          html_url: `https://github.com/${repo}/pull/8972`,
          user: { login: "oz", id: 100 },
          head: { sha: "sha1" },
          updated_at: "2026-11-30T12:00:00Z",
        },
      },
      status: "processing",
      attempts: 1,
      availableAt: createdAt,
      claimedAt: createdAt,
      createdAt,
      lanes: [],
    },
    live,
  );
  const channel = slack.channels[0]?.id;
  if (!channel) throw new Error("the PR channel was not created");
  return channel;
}

const linkFlo = () =>
  upsertIdentity(db, {
    githubUserId: 7,
    githubLogin: "flo",
    slackUserId: "U7",
    source: "self-link",
  });

const app = () =>
  createSlackCiCommandRoute({
    db,
    logger: createLogger("error"),
    signingSecret: SIGNING_SECRET,
    slackTeamId: TEAM_ID,
    repos: new Set(["unkeyed/unkey"]),
    nudge,
    now: () => NOW,
  });

const form = (fields: Record<string, string>) =>
  new URLSearchParams({
    command: "/keanu",
    team_id: TEAM_ID,
    user_id: "U7",
    trigger_id: "1337.42.abc",
    ...fields,
  }).toString();

const post = (body: string, signature = sign(body)) =>
  app().request(SLACK_CI_COMMAND_PATH, {
    method: "POST",
    body,
    headers: {
      "x-slack-request-timestamp": TS,
      "x-slack-signature": signature,
      "content-type": "application/x-www-form-urlencoded",
    },
  });

const queued = () => db.select().from(jobs) as Promise<JobRow[]>;

describe("/keanu slash command", () => {
  it("queues the command, then the job dispatches it as the linked GitHub user", async () => {
    const channel = await openPrChannel();
    await linkFlo();

    const res = await post(form({ channel_id: channel, text: "deploy" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ response_type: "ephemeral" });
    expect(nudge).toHaveBeenCalledOnce();

    const [job] = await queued();
    if (!job) throw new Error("no job was queued");
    await createDispatcher(deps())(job, live);
    expect(dispatched).toEqual([
      { repo: "unkeyed/unkey", eventType: "keanu.deploy-preview", pr: 8972, requestedBy: "flo" },
    ]);
  });

  it("queues one job for a repeated invocation", async () => {
    const channel = await openPrChannel();
    await linkFlo();
    await post(form({ channel_id: channel, text: "bump-sdk" }));
    await post(form({ channel_id: channel, text: "bump-sdk" }));

    expect(await queued()).toHaveLength(1);
    expect(nudge).toHaveBeenCalledOnce();
  });

  it.each([
    ["an unknown command", { text: "ship-it" }, "/keanu bump-sdk"],
    ["a channel that is not a PR's", { channel_id: "C-general", text: "deploy" }, "PR's channel"],
  ])("answers %s without queueing", async (_, fields, answer) => {
    const channel = await openPrChannel();
    await linkFlo();
    const res = await post(form({ channel_id: channel, ...fields }));

    expect(((await res.json()) as { text: string }).text).toContain(answer);
    expect(await queued()).toEqual([]);
  });

  it("asks an unlinked Slack user to link GitHub first", async () => {
    const channel = await openPrChannel();
    const res = await post(form({ channel_id: channel, text: "deploy" }));

    expect(((await res.json()) as { text: string }).text).toContain("/link-github");
    expect(await queued()).toEqual([]);
  });

  it("refuses a PR channel for a repo without CI commands", async () => {
    const channel = await openPrChannel("unkeyed/other");
    await linkFlo();
    const res = await post(form({ channel_id: channel, text: "deploy" }));

    expect(((await res.json()) as { text: string }).text).toContain("aren't turned on");
    expect(await queued()).toEqual([]);
  });

  it("rejects a bad signature and another workspace", async () => {
    const channel = await openPrChannel();
    await linkFlo();
    const body = form({ channel_id: channel, text: "deploy" });

    expect((await post(body, "v0=bad")).status).toBe(401);
    expect((await post(form({ channel_id: channel, team_id: "T999" }))).status).toBe(403);
    expect(await queued()).toEqual([]);
  });
});
