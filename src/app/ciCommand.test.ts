import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../db/client.ts";
import type { JobRow } from "../db/schema.ts";
import { createTestDb } from "../db/testDb.ts";
import { SLACK_CI_COMMAND_EVENT, slackCiCommandRaw } from "../events/schemas.ts";
import type { RepositoryDispatch } from "../github/dispatches.ts";
import type { PullRequestSnapshot } from "../github/pullRequestSnapshot.ts";
import type { CiCommands } from "../pr/ciCommand.ts";
import { handlerDeps } from "../testing/deps.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { createDispatcher } from "./handlers.ts";

let db: Db;
let slack: FakeSlackGateway;
let close: () => Promise<void>;
let dispatched: RepositoryDispatch[];
let failNextDispatch: boolean;
let headRepo: string | undefined;
let prState: "open" | "closed";
let writers: Set<string>;
let failNextAccessRead: boolean;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = () => t.client.close();
  slack = new FakeSlackGateway();
  dispatched = [];
  failNextDispatch = false;
  headRepo = "Unkeyed/Unkey";
  prState = "open";
  writers = new Set(["flo"]);
  failNextAccessRead = false;
});
afterEach(() => close());

const snapshot = (): PullRequestSnapshot => ({
  repo: "Unkeyed/Unkey",
  number: 8972,
  githubPrId: 999,
  title: "Move databases to the API",
  url: "https://github.com/unkeyed/unkey/pull/8972",
  author: { id: 100, login: "oz", isBot: false },
  draft: true,
  headSha: "sha1",
  headRef: "oz/databases",
  baseRef: "main",
  updatedAt: "2026-11-30T12:00:00Z",
  requestedReviewers: [],
  state: prState,
  merged: false,
  headRepo,
});

const ciCommands = (repos = ["unkeyed/unkey"]): CiCommands => ({
  repos: new Set(repos),
  dispatch: async (d) => {
    if (failNextDispatch) {
      failNextDispatch = false;
      throw new Error("GitHub API returned HTTP 502");
    }
    dispatched.push(d);
  },
  fetchSnapshot: async () => ({ snapshot: snapshot(), remaining: 5000 }),
  fetchWriteAccess: async (_, login) => {
    if (failNextAccessRead) {
      failNextAccessRead = false;
      throw new Error("GitHub API returned HTTP 502");
    }
    return writers.has(login);
  },
});

const live = new AbortController().signal;
let deliveries = 0;

const job = (event: string, raw: Record<string, unknown>): JobRow => {
  deliveries += 1;
  const createdAt = new Date(Date.UTC(2026, 10, 30, 12, 0, deliveries));
  return {
    id: `delivery-${deliveries}`,
    deliveryId: `delivery-${deliveries}`,
    event,
    action: typeof raw.action === "string" ? raw.action : null,
    raw,
    status: "processing",
    attempts: 1,
    availableAt: createdAt,
    claimedAt: createdAt,
    createdAt,
    lanes: [],
  };
};

const opened = () =>
  job("pull_request", {
    action: "opened",
    repository: { full_name: "Unkeyed/Unkey" },
    pull_request: {
      number: 8972,
      id: 999,
      draft: true,
      title: "Move databases to the API",
      html_url: "https://github.com/unkeyed/unkey/pull/8972",
      user: { login: "oz", id: 100, type: "User" },
      head: { sha: "sha1" },
      updated_at: "2026-11-30T12:00:00Z",
    },
  });

const comment = (
  body: string,
  over: { id?: number; action?: string; association?: string; userType?: string } = {},
) =>
  job("issue_comment", {
    action: over.action ?? "created",
    repository: { full_name: "Unkeyed/Unkey" },
    issue: { number: 8972, pull_request: {}, user: { login: "oz" } },
    comment: {
      id: over.id ?? 501,
      body,
      html_url: "https://github.com/unkeyed/unkey/pull/8972#issuecomment-501",
      user: { login: "flo", id: 7, type: over.userType ?? "User" },
      author_association: over.association ?? "MEMBER",
    },
  });

const replies = () => slack.messages.filter((m) => /CI|command/.test(m.text));

async function withOpenPr(deps = handlerDeps(db, slack, { ciCommands: ciCommands() })) {
  const dispatch = createDispatcher(deps);
  await dispatch(opened(), live);
  return dispatch;
}

describe("CI commands from a PR comment", () => {
  it("dispatches the command once and acknowledges it in the PR channel", async () => {
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu deploy"), live);
    await dispatch(comment("/keanu deploy"), live);

    expect(dispatched).toEqual([
      {
        repo: "Unkeyed/Unkey",
        eventType: "keanu.deploy-preview",
        pr: 8972,
        requestedBy: "flo",
      },
    ]);
    expect(replies().map((m) => m.text)).toEqual(["flo asked CI to deploy a preview of this PR"]);
    expect(replies()[0]?.channel).toBe(slack.channels[0]?.id);
  });

  it("dispatches each new comment, so asking again runs again", async () => {
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu bump-sdk", { id: 501 }), live);
    await dispatch(comment("/keanu bump-sdk", { id: 502 }), live);

    expect(dispatched.map((d) => d.eventType)).toEqual(["keanu.bump-sdk", "keanu.bump-sdk"]);
  });

  it.each(["OWNER", "COLLABORATOR"])("accepts a comment from an %s", async (association) => {
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu deploy", { association }), live);
    expect(dispatched).toHaveLength(1);
  });

  it.each(["MEMBER", "COLLABORATOR"])(
    "refuses commands from a read-only %s",
    async (association) => {
      writers.clear();
      const dispatch = await withOpenPr();
      await dispatch(comment("/keanu bump-sdk", { association }), live);

      expect(dispatched).toEqual([]);
      expect(JSON.stringify(replies()[0]?.blocks)).toContain(
        "flo doesn't have write access to Unkeyed/Unkey",
      );
    },
  );

  it("retries a comment access-check failure without dispatching prematurely", async () => {
    const dispatch = await withOpenPr();
    failNextAccessRead = true;
    await expect(dispatch(comment("/keanu bump-sdk"), live)).rejects.toThrow("HTTP 502");
    expect(dispatched).toEqual([]);
    expect(replies()).toEqual([]);

    await dispatch(comment("/keanu bump-sdk"), live);
    expect(dispatched).toHaveLength(1);
    expect(replies()).toHaveLength(1);
  });

  it.each([
    ["a contributor", { association: "CONTRIBUTOR" }],
    ["a stranger", { association: "NONE" }],
    ["a bot, even a member", { association: "MEMBER", userType: "Bot" }],
  ])("ignores a command from %s", async (_, over) => {
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu deploy", over), live);
    expect(dispatched).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it.each([
    ["an edited comment", comment("/keanu deploy", { action: "edited" })],
    ["a comment that only mentions the command", comment("Run /keanu deploy please")],
  ])("ignores %s", async (_, payload) => {
    const dispatch = await withOpenPr();
    await dispatch(payload, live);
    expect(dispatched).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it("refuses a PR from a fork without dispatching", async () => {
    headRepo = "someone/unkey";
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu deploy"), live);

    expect(dispatched).toEqual([]);
    expect(replies()).toHaveLength(1);
    expect(JSON.stringify(replies()[0]?.blocks)).toContain("comes from a fork");
  });

  it("refuses a closed PR without dispatching", async () => {
    prState = "closed";
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu deploy"), live);

    expect(dispatched).toEqual([]);
    expect(JSON.stringify(replies()[0]?.blocks)).toContain("this PR is closed");
  });

  it("lists the commands for an unknown subcommand", async () => {
    const dispatch = await withOpenPr();
    await dispatch(comment("/keanu ship-it"), live);

    expect(dispatched).toEqual([]);
    const help = JSON.stringify(replies()[0]?.blocks);
    expect(help).toContain("/keanu deploy");
    expect(help).toContain("/keanu bump-sdk");
  });

  it("does nothing for a repo that is not enabled, or with the feature off", async () => {
    const notListed = await withOpenPr(
      handlerDeps(db, slack, { ciCommands: ciCommands(["unkeyed/other"]) }),
    );
    await notListed(comment("/keanu deploy", { id: 501 }), live);

    const off = createDispatcher(handlerDeps(db, slack));
    await off(comment("/keanu deploy", { id: 502 }), live);

    expect(dispatched).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it("fails the job when the dispatch fails, and dispatches on the retry", async () => {
    const dispatch = await withOpenPr();
    failNextDispatch = true;
    await expect(dispatch(comment("/keanu deploy"), live)).rejects.toThrow("HTTP 502");
    expect(replies()).toEqual([]);

    await dispatch(comment("/keanu deploy"), live);
    expect(dispatched).toHaveLength(1);
    expect(replies()).toHaveLength(1);
  });
});

describe("CI commands from Slack", () => {
  const slashCommand = (triggerId: string, requestedBy = "flo") =>
    job(
      SLACK_CI_COMMAND_EVENT,
      slackCiCommandRaw({
        repo: "Unkeyed/Unkey",
        number: 8972,
        command: "bump-sdk",
        requestedBy,
        triggerId,
      }),
    );

  it("dispatches once per slash-command invocation", async () => {
    const dispatch = await withOpenPr();
    await dispatch(slashCommand("trigger-1"), live);
    await dispatch(slashCommand("trigger-1"), live);
    await dispatch(slashCommand("trigger-2"), live);

    expect(dispatched).toEqual([
      { repo: "Unkeyed/Unkey", eventType: "keanu.bump-sdk", pr: 8972, requestedBy: "flo" },
      { repo: "Unkeyed/Unkey", eventType: "keanu.bump-sdk", pr: 8972, requestedBy: "flo" },
    ]);
    expect(replies().map((m) => m.text)).toEqual([
      "flo asked CI to regenerate the dashboard SDK on this PR's branch",
      "flo asked CI to regenerate the dashboard SDK on this PR's branch",
    ]);
  });

  it.each([
    ["can only read the repo", "reader"],
    ["is not a collaborator", "stranger"],
  ])("refuses a user who %s, without dispatching", async (_, login) => {
    const dispatch = await withOpenPr();
    await dispatch(slashCommand("trigger-1", login), live);

    expect(dispatched).toEqual([]);
    expect(replies()).toHaveLength(1);
    expect(JSON.stringify(replies()[0]?.blocks)).toContain(
      `${login} doesn't have write access to Unkeyed/Unkey`,
    );
  });

  it("fails the job when GitHub can't answer the access check, and dispatches on the retry", async () => {
    const dispatch = await withOpenPr();
    failNextAccessRead = true;
    await expect(dispatch(slashCommand("trigger-1"), live)).rejects.toThrow("HTTP 502");
    expect(dispatched).toEqual([]);
    expect(replies()).toEqual([]);

    await dispatch(slashCommand("trigger-1"), live);
    expect(dispatched).toHaveLength(1);
    expect(replies()).toHaveLength(1);
  });
});
