import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "#lib";
import { type SlackGateway, createSlackGateway } from "#slack";
import type { Db } from "../db/client.ts";
import { useTestDb } from "../db/testDb.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { type ShippedDeps, notifyShipped } from "./shipped.ts";
import { applyPullRequestSource, prId } from "./store.ts";

let db: Db;
let slack: FakeSlackGateway;

useTestDb((database) => {
  db = database;
});
beforeEach(async () => {
  slack = new FakeSlackGateway();
  await applyPullRequestSource(db, {
    repoFullName: "unkey/api",
    number: 1423,
    githubPrId: 999,
    currentState: "merged",
  });
});

const input = () => ({
  prId: prId("unkey/api", 1423),
  pr: {
    repo: "unkey/api",
    number: 1423,
    title: "Add auth",
    url: "https://github.com/unkey/api/pull/1423",
    authorLogin: "oz",
  },
  authorLabel: async () => "Oz Perkins",
});

const deps = (shippedChannel?: string): ShippedDeps => ({
  db,
  slack,
  logger: createLogger("error"),
  shippedChannel,
});

describe("notifyShipped (R12)", () => {
  it("posts a shipped announcement to a channel given by id", async () => {
    await notifyShipped(deps("C0SHIPPED"), input());
    const msg = slack.messages.at(-1);
    expect(msg?.channel).toBe("C0SHIPPED");
    const text = JSON.stringify(msg?.blocks);
    expect(text).toContain("unkey/api#1423");
    expect(text).toContain("has shipped — by Oz Perkins");
  });

  it("resolves a channel name to its id", async () => {
    await slack.createChannel("shipped");
    await notifyShipped(deps("#shipped"), input());
    expect(slack.messages.at(-1)?.channel).toBe("C1");
  });

  it("does not look the channel up again once the announcement was sent", async () => {
    await slack.createChannel("shipped");
    await notifyShipped(deps("#shipped"), input());

    const restarted = new FakeSlackGateway();
    await restarted.createChannel("shipped");
    const findChannelByName = vi.spyOn(restarted, "findChannelByName");
    await notifyShipped({ ...deps("#shipped"), slack: restarted }, input());

    expect(findChannelByName).not.toHaveBeenCalled();
    expect(restarted.messages).toHaveLength(0);
  });

  it("does nothing when no shipped channel is configured", async () => {
    await notifyShipped(deps(undefined), input());
    expect(slack.messages).toHaveLength(0);
  });

  it("skips (warns) when the named channel does not exist", async () => {
    await notifyShipped(deps("nonexistent"), input());
    expect(slack.messages).toHaveLength(0);
  });

  it("is idempotent — a redelivered merge does not double-post", async () => {
    await notifyShipped(deps("C0SHIPPED"), input());
    await notifyShipped(deps("C0SHIPPED"), input());
    expect(slack.messages).toHaveLength(1);
  });
});

describe("notifyShipped with a channel name, through the real gateway", () => {
  const ID = "C0SHIPPED";
  const refusal = (error: string) => ({ data: { error } });

  /** Slack with one channel, "shipped", that takes a post by ID or `#name` and everything else by ID. */
  function fakeWeb(
    state: { member?: boolean; archived?: boolean; name?: string } = {},
    now?: () => number,
  ) {
    const channel = { member: true, archived: false, name: "shipped", posted: new Set(), ...state };
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const sleep = vi.fn(async () => {});
    let failNextPost: unknown;
    const apiCall = async (method: string, args: Record<string, unknown> = {}) => {
      calls.push({ method, args });
      if (method === "conversations.list") return { channels: [{ id: ID, name: channel.name }] };
      const byName = args.channel === `#${channel.name}`;
      if (args.channel !== ID && !(byName && method === "chat.postMessage")) {
        throw refusal("channel_not_found");
      }
      if (method === "conversations.join") channel.member = true;
      if (method === "conversations.unarchive") channel.archived = false;
      if (method !== "chat.postMessage") return {};
      const failure = failNextPost;
      failNextPost = undefined;
      if (failure) throw failure;
      if (channel.archived) throw refusal("is_archived");
      if (!channel.member) throw refusal("not_in_channel");
      channel.posted.add(args.client_msg_id);
      return { ts: "1.2", channel: ID };
    };
    const targets = (method: string) =>
      calls.filter((c) => c.method === method).map((c) => c.args.channel);
    return {
      channel,
      calls,
      targets,
      sleep,
      lists: () => targets("conversations.list").length,
      failPost: (error: unknown) => {
        failNextPost = error;
      },
      gateway: (): SlackGateway => createSlackGateway("unused", { web: { apiCall }, now, sleep }),
    };
  }

  const mergedPr = async (number: number) => {
    await applyPullRequestSource(db, {
      repoFullName: "unkey/api",
      number,
      githubPrId: number,
      currentState: "merged",
    });
    return { ...input(), prId: prId("unkey/api", number) };
  };

  it.each(["shipped", "#shipped"])(
    "posts to %s without listing channels, then keeps the ID Slack answered with",
    async (name) => {
      const web = fakeWeb();
      const d = { ...deps(name), slack: web.gateway() };
      await notifyShipped(d, input());
      await notifyShipped(d, input());
      expect(web.targets("chat.postMessage")).toEqual(["#shipped"]);

      web.channel.name = "releases";
      await notifyShipped(d, await mergedPr(1424));
      expect(web.targets("chat.postMessage")).toEqual(["#shipped", ID]);
      expect(web.lists()).toBe(0);
    },
  );

  it.each([
    ["not joined", { member: false }, "conversations.join"],
    ["archived", { archived: true }, "conversations.unarchive"],
  ])("finds the ID of a channel that is %s, repairs it and posts", async (_, state, repair) => {
    const web = fakeWeb(state);
    const d = { ...deps("shipped"), slack: web.gateway() };
    await notifyShipped(d, input());

    expect(web.targets(repair)).toEqual([ID]);
    expect(web.lists()).toBe(1);
    expect(web.targets("chat.postMessage")).toEqual(["#shipped", ID, ID]);
    const ids = web.calls.flatMap((c) => c.args.client_msg_id ?? []);
    expect(new Set(ids).size).toBe(1);

    await notifyShipped(d, input());
    expect(web.targets("chat.postMessage")).toHaveLength(3);
  });

  it("warns and skips a name that does not exist, and announces once it does", async () => {
    let now = 1_000_000;
    const web = fakeWeb({ name: "general" }, () => now);
    const warn = vi.fn();
    const d = {
      ...deps("shipped"),
      slack: web.gateway(),
      logger: { ...createLogger("error"), warn },
    };
    await notifyShipped(d, input());
    await notifyShipped(d, input());
    expect(warn).toHaveBeenCalledTimes(2);
    expect(web.lists()).toBe(1);

    web.channel.name = "shipped";
    now += 5 * 60_000;
    await notifyShipped(d, input());
    expect(warn).toHaveBeenCalledTimes(2);
    expect(web.targets("chat.postMessage")).toEqual(["#shipped", "#shipped"]);
    expect(web.lists()).toBe(1);
  });

  it.each([
    ["got no answer", new Error("socket hang up")],
    ["failed inside Slack", refusal("internal_error")],
  ])("does not post again when the post by name %s, as it may have landed", async (_, failure) => {
    const web = fakeWeb();
    web.failPost(failure);
    await expect(
      notifyShipped({ ...deps("shipped"), slack: web.gateway() }, input()),
    ).rejects.toThrow();
    expect(web.targets("chat.postMessage")).toEqual(["#shipped"]);
    expect(web.lists()).toBe(0);
  });

  it.each([
    ["posts each one by ID", {}, 0, ["#shipped", ID, ID]],
    ["joins once and posts each one", { member: false }, 1, ["#shipped", ID, ID, ID]],
  ])("for merges that arrive together, %s", async (_, state, lists, posts) => {
    const web = fakeWeb(state);
    const d = { ...deps("shipped"), slack: web.gateway() };
    const others = await Promise.all([1424, 1425].map(mergedPr));
    await Promise.all([input(), ...others].map((pr) => notifyShipped(d, pr)));

    expect(web.lists()).toBe(lists);
    // An unjoined channel refuses the first post by ID too; the join then repeats it.
    const repeated = lists === 1 ? [ID] : [];
    expect(web.targets("chat.postMessage")).toEqual([...posts, ...repeated]);
    expect(web.channel.posted.size).toBe(3);
  });

  it("does not queue merges behind each other to learn that the name is wrong", async () => {
    const web = fakeWeb({ name: "general" });
    const d = { ...deps("shipped"), slack: web.gateway() };
    const others = await Promise.all([1424, 1425].map(mergedPr));
    await Promise.all([input(), ...others].map((pr) => notifyShipped(d, pr)));
    expect(web.targets("chat.postMessage")).toEqual(["#shipped"]);
    expect(web.lists()).toBe(1);
    expect(web.sleep).not.toHaveBeenCalled();
  });

  it("lets a merge post on its own when the one ahead of it got no answer", async () => {
    const web = fakeWeb();
    web.failPost(new Error("socket hang up"));
    const d = { ...deps("shipped"), slack: web.gateway() };
    const other = await mergedPr(1424);
    const results = await Promise.allSettled([input(), other].map((pr) => notifyShipped(d, pr)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(web.targets("chat.postMessage")).toEqual(["#shipped", "#shipped"]);
    expect(web.channel.posted.size).toBe(1);
  });

  it("does not list or retry when a channel given by ID is refused", async () => {
    const web = fakeWeb();
    web.failPost(refusal("restricted_action"));
    await expect(notifyShipped({ ...deps(ID), slack: web.gateway() }, input())).rejects.toThrow();
    expect(web.targets("chat.postMessage")).toEqual([ID]);
    expect(web.lists()).toBe(0);
  });
});
