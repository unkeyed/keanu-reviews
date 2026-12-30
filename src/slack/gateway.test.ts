import { ErrorCode } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";
import { Retry } from "#lib";
import type { ClientMsgId } from "#lib";
import type { MessageImage, SlackBlock } from "./catalog.ts";
import { BOT, type SlackGateway, type SlackWebApi, createSlackGateway } from "./gateway.ts";

interface FlatPost {
  channel: string;
  text: string;
  blocks?: SlackBlock[];
  images?: readonly MessageImage[];
  threadTs?: string;
  clientMsgId?: string;
  username?: string;
  iconUrl?: string;
  authorUserToken?: string;
  authorUserId?: string;
}

async function postMessage(slack: SlackGateway, msg: FlatPost) {
  const poster = msg.authorUserToken
    ? { kind: "user" as const, userId: msg.authorUserId ?? "", token: msg.authorUserToken }
    : msg.username || msg.iconUrl
      ? { kind: "bot-as" as const, username: msg.username, iconUrl: msg.iconUrl }
      : BOT;
  const ts = await slack.post(
    msg.channel,
    { text: msg.text, blocks: msg.blocks, images: msg.images },
    { poster, threadTs: msg.threadTs, clientMsgId: msg.clientMsgId as ClientMsgId },
  );
  return { ts };
}

function updateMessage(
  slack: SlackGateway,
  u: Omit<FlatPost, "threadTs" | "clientMsgId"> & { ts: string },
) {
  return slack.update(
    u.channel,
    u.ts,
    { text: u.text, blocks: u.blocks, images: u.images },
    u.authorUserToken,
  );
}

const userWeb = (leave: (args: unknown) => unknown): SlackWebApi => ({
  apiCall: async (_method, args) => leave(args),
});

function fakeWebApi() {
  const mocks = {
    conversations: {
      create: vi.fn(
        async (): Promise<{ channel?: { id?: string } }> => ({ channel: { id: "C123" } }),
      ),
      join: vi.fn(async () => ({})),
      rename: vi.fn(async () => ({})),
      setTopic: vi.fn(async () => ({})),
      archive: vi.fn(async () => ({})),
      unarchive: vi.fn(async () => ({})),
      info: vi.fn(async () => ({ channel: { is_archived: false } })),
      invite: vi.fn(async () => ({})),
      members: vi.fn(
        async (): Promise<{
          members?: unknown;
          response_metadata?: { next_cursor?: unknown };
        }> => ({
          members: [],
          response_metadata: { next_cursor: "" },
        }),
      ),
      leave: vi.fn(async () => ({})),
      list: vi.fn(
        async (): Promise<{
          channels?: unknown;
          response_metadata?: { next_cursor?: unknown };
        }> => ({ channels: [], response_metadata: { next_cursor: "" } }),
      ),
    },
    users: {
      lookupByEmail: vi.fn(
        async (): Promise<{ user?: { id?: string } }> => ({ user: { id: "U123" } }),
      ),
      info: vi.fn(
        async (): Promise<{
          user?: {
            name?: string;
            real_name?: string;
            profile?: { display_name?: string; real_name?: string; image_72?: string };
          };
        }> => ({ user: { real_name: "Real Name", profile: { display_name: "Display Name" } } }),
      ),
    },
    chat: vi.fn(
      async (_method: string, _args?: unknown): Promise<{ ts?: unknown }> => ({
        ts: "171234.5678",
      }),
    ),
  };
  const web = {
    ...mocks,
    apiCall: (method: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (method.startsWith("chat.")) return web.chat(method, args);
      const [ns, name] = method.split(".") as ["conversations" | "users", string];
      const group = web[ns] as unknown as Record<string, (a: unknown) => Promise<unknown>>;
      const fn = group[name];
      if (!fn) throw new Error(`fake Slack has no ${method}`);
      return fn(args);
    },
  };
  return web;
}

describe("Slack Web API adapter", () => {
  it("unarchives and retries a write that hits is_archived (recovers stuck channels)", async () => {
    const web = fakeWebApi();
    web.conversations.rename
      .mockRejectedValueOnce({ data: { error: "is_archived" } })
      .mockResolvedValueOnce({});
    const slack = createSlackGateway("unused", { web });

    await slack.rename("C123", "pr-renamed");
    expect(web.conversations.unarchive).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.conversations.rename).toHaveBeenCalledTimes(2);
  });

  it("heals a channel that is both archived and left, then posts", async () => {
    const web = fakeWebApi();
    web.chat
      .mockRejectedValueOnce({ data: { error: "is_archived" } })
      .mockRejectedValueOnce({ data: { error: "not_in_channel" } })
      .mockResolvedValueOnce({ ts: "1.2" });
    const slack = createSlackGateway("unused", { web });

    await expect(postMessage(slack, { channel: "C123", text: "hi" })).resolves.toEqual({
      ts: "1.2",
    });
    expect(web.conversations.unarchive).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.conversations.join).toHaveBeenCalledWith({ channel: "C123" });
  });

  it("posts as the user via their token, inviting them on not_in_channel then retrying", async () => {
    const web = fakeWebApi();
    const userPost = vi
      .fn()
      .mockRejectedValueOnce({ data: { error: "not_in_channel" } })
      .mockResolvedValueOnce({ ts: "9.9" });
    const userWebFactory = vi.fn(() => ({ apiCall: userPost }) as never);
    const slack = createSlackGateway("unused", { web, userWebFactory });

    await expect(
      postMessage(slack, {
        channel: "C123",
        text: "hi",
        authorUserToken: "xoxp-flo",
        authorUserId: "U7",
      }),
    ).resolves.toEqual({ ts: "9.9" });

    expect(userWebFactory).toHaveBeenCalledWith("xoxp-flo");
    expect(web.conversations.invite).toHaveBeenCalledWith({ channel: "C123", users: "U7" });
    expect(userPost).toHaveBeenCalledTimes(2);
    expect(web.chat).not.toHaveBeenCalled();
  });

  it("unarchives with the bot and retries a user post that hits is_archived (B4)", async () => {
    const web = fakeWebApi();
    const userPost = vi
      .fn()
      .mockRejectedValueOnce({ data: { error: "is_archived" } })
      .mockResolvedValueOnce({ ts: "9.9" });
    const slack = createSlackGateway("unused", {
      web,
      userWebFactory: () => ({ apiCall: userPost }) as never,
    });

    await expect(
      postMessage(slack, {
        channel: "C123",
        text: "hi",
        authorUserToken: "xoxp-flo",
        authorUserId: "U7",
      }),
    ).resolves.toEqual({ ts: "9.9" });
    expect(web.conversations.unarchive).toHaveBeenCalledWith({ channel: "C123" });
    expect(userPost).toHaveBeenCalledTimes(2);
    expect(web.chat).not.toHaveBeenCalled();
  });

  it("propagates a dead user token so the caller can drop it and fall back", async () => {
    const web = fakeWebApi();
    const userWebFactory = vi.fn(
      () =>
        ({
          apiCall: vi.fn(async () => {
            throw { data: { error: "token_revoked" } };
          }),
        }) as never,
    );
    const slack = createSlackGateway("unused", { web, userWebFactory });

    await expect(
      postMessage(slack, {
        channel: "C123",
        text: "hi",
        authorUserToken: "xoxp-dead",
        authorUserId: "U7",
      }),
    ).rejects.toMatchObject({ code: "token_revoked", deadToken: true });
    expect(web.conversations.invite).not.toHaveBeenCalled();
    expect(web.chat).not.toHaveBeenCalled();
  });

  it("suppresses link unfurling on both bot and user posts", async () => {
    const web = fakeWebApi();
    const userPost = vi.fn(async () => ({ ts: "9.9" }));
    const userWebFactory = vi.fn(() => ({ apiCall: userPost }) as never);
    const slack = createSlackGateway("unused", { web, userWebFactory });

    await postMessage(slack, { channel: "C123", text: "bot" });
    expect(web.chat).toHaveBeenCalledWith(
      "chat.postMessage",
      expect.objectContaining({ unfurl_links: false, unfurl_media: false }),
    );

    await postMessage(slack, { channel: "C123", text: "user", authorUserToken: "xoxp-flo" });
    expect(userPost).toHaveBeenCalledWith(
      "chat.postMessage",
      expect.objectContaining({ unfurl_links: false, unfurl_media: false }),
    );
  });

  it("edits a bot-authored message with the bot token via chat.update", async () => {
    const web = fakeWebApi();
    const slack = createSlackGateway("unused", { web });

    await updateMessage(slack, { channel: "C123", ts: "1.2", text: "new", blocks: [] });

    expect(web.chat).toHaveBeenCalledWith("chat.update", {
      channel: "C123",
      ts: "1.2",
      text: "new",
      blocks: [],
    });
  });

  it("edits a user-authored message with that user's token, not the bot", async () => {
    const web = fakeWebApi();
    const userUpdate = vi.fn(async () => ({ ok: true }));
    const userWebFactory = vi.fn(() => ({ apiCall: userUpdate }) as never);
    const slack = createSlackGateway("unused", { web, userWebFactory });

    await updateMessage(slack, {
      channel: "C123",
      ts: "1.2",
      text: "new",
      authorUserToken: "xoxp-flo",
    });

    expect(userWebFactory).toHaveBeenCalledWith("xoxp-flo");
    expect(userUpdate).toHaveBeenCalledWith("chat.update", expect.objectContaining({ ts: "1.2" }));
    expect(web.chat).not.toHaveBeenCalled();
  });

  describe("images", () => {
    const images = [
      {
        kind: "embed",
        imageUrl: "https://bot.example.com/m/a.png",
        sourceUrl: "https://gh/a",
        alt: "a",
      },
      { kind: "link", sourceUrl: "https://gh/b|<x>", alt: "b <!here>|" },
    ] as const;
    const textBlock = { type: "section", text: { type: "mrkdwn", text: "body" } } as const;
    const imageBlock = {
      type: "image",
      image_url: "https://bot.example.com/m/a.png",
      alt_text: "a",
    };
    const linksRow = (text: string) => ({
      type: "context",
      elements: [{ type: "mrkdwn", text }],
    });
    const invalidBlocks = { data: { ok: false, error: "invalid_blocks" } };
    const blocksSent = (mock: { mock: { calls: unknown[][] } }) =>
      mock.mock.calls.map((c) => (c[1] as { blocks?: unknown }).blocks);

    it("renders embeds as image blocks and links in one row, after the message's blocks", async () => {
      const web = fakeWebApi();
      const slack = createSlackGateway("unused", { web });

      await postMessage(slack, { channel: "C1", text: "t", blocks: [textBlock], images });

      expect(blocksSent(web.chat)).toEqual([
        [textBlock, imageBlock, linksRow("Image: <https://gh/b%7C%3Cx%3E|b &lt;!here&gt;¦>")],
      ]);
    });

    it("cuts long alt text on a character boundary, never inside an emoji", async () => {
      const web = fakeWebApi();
      const slack = createSlackGateway("unused", { web });
      const alt = `a${"😀".repeat(2_500)}`;

      await postMessage(slack, {
        channel: "C1",
        text: "t",
        images: [{ ...images[0], alt }],
      });

      expect(blocksSent(web.chat)[0]).toEqual([
        { ...imageBlock, alt_text: `a${"😀".repeat(1_999)}` },
      ]);
    });

    it("re-posts a bot message with every image as a link when Slack refuses an embed", async () => {
      const web = fakeWebApi();
      web.chat.mockRejectedValueOnce(invalidBlocks).mockResolvedValueOnce({ ts: "1.1" });
      const onImageFallback = vi.fn();
      const slack = createSlackGateway("unused", { web, onImageFallback });

      await expect(
        postMessage(slack, {
          channel: "C1",
          text: "t",
          blocks: [textBlock],
          images,
          clientMsgId: "m1",
        }),
      ).resolves.toEqual({ ts: "1.1" });

      expect(blocksSent(web.chat)).toEqual([
        [textBlock, imageBlock, expect.objectContaining({ type: "context" })],
        [
          textBlock,
          linksRow("Images: <https://gh/a|a> · <https://gh/b%7C%3Cx%3E|b &lt;!here&gt;¦>"),
        ],
      ]);
      expect((web.chat.mock.calls as unknown[][])[1]?.[1]).toMatchObject({
        client_msg_id: "m1",
        text: "t",
      });
      expect(onImageFallback).toHaveBeenCalledWith({
        channel: "C1",
        method: "chat.postMessage",
        embeds: 1,
      });
    });

    it("re-posts a user-token message with links, still as the user", async () => {
      const web = fakeWebApi();
      const userPost = vi
        .fn()
        .mockRejectedValueOnce(invalidBlocks)
        .mockResolvedValueOnce({ ts: "9.9" });
      const userWebFactory = vi.fn(() => ({ apiCall: userPost }) as never);
      const slack = createSlackGateway("unused", { web, userWebFactory });

      await expect(
        postMessage(slack, { channel: "C1", text: "t", images, authorUserToken: "xoxp-flo" }),
      ).resolves.toEqual({ ts: "9.9" });

      expect(blocksSent(userPost)[1]).toEqual([
        linksRow("Images: <https://gh/a|a> · <https://gh/b%7C%3Cx%3E|b &lt;!here&gt;¦>"),
      ]);
      expect(web.chat).not.toHaveBeenCalled();
    });

    it("re-sends an edit with links when Slack refuses an embed", async () => {
      const web = fakeWebApi();
      web.chat.mockRejectedValueOnce(invalidBlocks).mockResolvedValueOnce({});
      const onImageFallback = vi.fn();
      const slack = createSlackGateway("unused", { web, onImageFallback });

      await updateMessage(slack, { channel: "C1", ts: "1.2", text: "t", images });

      expect(web.chat).toHaveBeenLastCalledWith("chat.update", {
        channel: "C1",
        ts: "1.2",
        text: "t",
        blocks: [linksRow("Images: <https://gh/a|a> · <https://gh/b%7C%3Cx%3E|b &lt;!here&gt;¦>")],
      });
      expect(onImageFallback).toHaveBeenCalledWith({
        channel: "C1",
        method: "chat.update",
        embeds: 1,
      });
    });

    it("propagates invalid_blocks when there was no embed to blame, and other errors as is", async () => {
      const web = fakeWebApi();
      web.chat.mockRejectedValueOnce(invalidBlocks);
      const slack = createSlackGateway("unused", { web });
      await expect(
        postMessage(slack, { channel: "C1", text: "t", images: [images[1]] }),
      ).rejects.toMatchObject({ code: "invalid_blocks" });

      web.chat.mockRejectedValueOnce({ data: { error: "msg_too_long" } });
      await expect(postMessage(slack, { channel: "C2", text: "t", images })).rejects.toMatchObject({
        code: "msg_too_long",
      });
      expect(web.chat).toHaveBeenCalledTimes(2);
    });

    describe("within Block Kit's length limits", () => {
      type Block = { text?: { text?: string }; elements?: { text?: string }[] } & Record<
        string,
        unknown
      >;
      const withinLimits = (b: Block) =>
        [b.text?.text, ...(b.elements ?? []).map((e) => e.text)].every(
          (t) => (t?.length ?? 0) <= 3000,
        ) &&
        String(b.image_url ?? "").length <= 3000 &&
        String(b.alt_text ?? "").length <= 2000;
      const limitedSlack = (refuseFirstImageFetch = false) => {
        let refused = !refuseFirstImageFetch;
        const apiCall = vi.fn(async (_method: string, args: { blocks?: Block[] }) => {
          const blocks = args.blocks ?? [];
          if (!refused && blocks.some((b) => b.type === "image")) {
            refused = true;
            throw invalidBlocks;
          }
          if (!blocks.every(withinLimits)) throw invalidBlocks;
          return { ts: "1.1" };
        });
        const web = fakeWebApi();
        web.chat = apiCall as unknown as typeof web.chat;
        return { web, apiCall };
      };
      const rowText = (apiCall: { mock: { calls: unknown[][] } }) =>
        (blocksSent(apiCall).at(-1) as Block[]).at(-1)?.elements?.[0]?.text ?? "";
      const longAlt = `Old flow: ${"R&D ".repeat(450)}`.trim();
      const deleted = "https://github.com/user-attachments/assets/0bad";

      it("posts the text with a long label clipped short", async () => {
        const { web, apiCall } = limitedSlack();
        const slack = createSlackGateway("unused", { web });

        await expect(
          postMessage(slack, {
            channel: "C1",
            text: "t",
            blocks: [textBlock],
            images: [{ kind: "link", sourceUrl: deleted, alt: longAlt }],
          }),
        ).resolves.toEqual({ ts: "1.1" });

        expect(blocksSent(apiCall).at(-1)).toContainEqual(textBlock);
        expect(rowText(apiCall)).toMatch(
          /^Image: <https:\/\/github\.com\/user-attachments\/assets\/0bad\|Old flow: R&amp;D R&amp;D [^|<>]*…>$/,
        );
        expect(rowText(apiCall).length).toBeLessThan(600);
      });

      it("fills the link row up to the limit and counts the links that don't fit", async () => {
        const { web, apiCall } = limitedSlack();
        const slack = createSlackGateway("unused", { web });
        const url = (n: number) => `https://img.example.com/${String(n).repeat(876)}`;

        await postMessage(slack, {
          channel: "C1",
          text: "t",
          blocks: [textBlock],
          images: [1, 2, 3, 4, 5].map((n) => ({ kind: "link", sourceUrl: url(n), alt: `p${n}` })),
        });

        expect(rowText(apiCall)).toBe(
          `Images: <${url(1)}|p1> · <${url(2)}|p2> · <${url(3)}|p3> · +2 more`,
        );
      });

      it("never sends an image URL longer than Slack accepts", async () => {
        const { web, apiCall } = limitedSlack();
        const slack = createSlackGateway("unused", { web });
        const huge = `https://img.example.com/c.png?q=${"x".repeat(3000)}`;

        await postMessage(slack, {
          channel: "C1",
          text: "t",
          blocks: [textBlock],
          images: [{ kind: "embed", imageUrl: huge, sourceUrl: huge, alt: "chart" }, images[0]],
        });

        expect(apiCall).toHaveBeenCalledTimes(1);
        expect(blocksSent(apiCall)[0]).toEqual([textBlock, imageBlock, linksRow("Image: +1 more")]);
      });

      it("lands an edit whose links-only resend carries a long label", async () => {
        const { web, apiCall } = limitedSlack(true);
        const slack = createSlackGateway("unused", { web });

        await updateMessage(slack, {
          channel: "C1",
          ts: "1.2",
          text: "t",
          blocks: [textBlock],
          images: [{ ...images[0], alt: longAlt }],
        });

        expect(apiCall).toHaveBeenCalledTimes(2);
        expect(blocksSent(apiCall)[1]).toEqual([
          textBlock,
          expect.objectContaining({ type: "context" }),
        ]);
      });
    });
  });

  it("deletes a bot-authored message with the bot token via chat.delete", async () => {
    const web = fakeWebApi();
    const slack = createSlackGateway("unused", { web });

    await slack.remove("C123", "1.2");

    expect(web.chat).toHaveBeenCalledWith("chat.delete", { channel: "C123", ts: "1.2" });
  });

  it("deletes a user-authored message with that user's token, not the bot", async () => {
    const web = fakeWebApi();
    const userDelete = vi.fn(async () => ({ ok: true }));
    const userWebFactory = vi.fn(() => ({ apiCall: userDelete }) as never);
    const slack = createSlackGateway("unused", { web, userWebFactory });

    await slack.remove("C123", "1.2", "xoxp-flo");

    expect(userWebFactory).toHaveBeenCalledWith("xoxp-flo");
    expect(userDelete).toHaveBeenCalledWith("chat.delete", { channel: "C123", ts: "1.2" });
    expect(web.chat).not.toHaveBeenCalled();
  });

  it("reads a channel's archived state via conversations.info", async () => {
    const web = fakeWebApi();
    web.conversations.info
      .mockResolvedValueOnce({ channel: { is_archived: true } })
      .mockResolvedValueOnce({ channel: { is_archived: false } })
      .mockRejectedValueOnce({ data: { error: "channel_not_found" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.isArchived("C1")).resolves.toBe(true);
    await expect(slack.isArchived("C1")).resolves.toBe(false);
    await expect(slack.isArchived("C_GONE")).resolves.toBeUndefined();
  });

  it("configures the production client to keep network retries inside durable leases", () => {
    const web = fakeWebApi();
    const webFactory = vi.fn(() => web);

    createSlackGateway("xoxb-secret", { webFactory });

    expect(webFactory).toHaveBeenCalledWith("xoxb-secret", {
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      timeout: 10_000,
    });
  });

  it("maps channel operations and skips an empty invite", async () => {
    const web = fakeWebApi();
    const slack = createSlackGateway("unused", { web });

    await expect(slack.createChannel("pr-123")).resolves.toBe("C123");
    await slack.rename("C123", "renamed");
    await slack.archive("C123");
    await slack.unarchive("C123");
    await slack.invite("C123", ["U1", "U2"]);
    await slack.invite("C123", []);

    expect(web.conversations.create).toHaveBeenCalledWith({ name: "pr-123" });
    expect(web.conversations.rename).toHaveBeenCalledWith({ channel: "C123", name: "renamed" });
    expect(web.conversations.archive).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.conversations.unarchive).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.conversations.invite).toHaveBeenCalledOnce();
    expect(web.conversations.invite).toHaveBeenCalledWith({
      channel: "C123",
      users: "U1,U2",
      force: true,
    });
  });

  it("returns users Slack permanently refuses instead of failing the invite", async () => {
    const web = fakeWebApi();
    web.conversations.invite
      .mockRejectedValueOnce({ data: { error: "user_is_restricted" } })
      .mockResolvedValueOnce({
        ok: true,
        errors: [
          { user: "U2", ok: false, error: "already_in_channel" },
          { user: "U3", ok: false, error: "cant_invite" },
        ],
      })
      .mockRejectedValueOnce({
        data: {
          error: "already_in_channel",
          errors: [
            { user: "U1", ok: false, error: "already_in_channel" },
            { user: "U4", ok: false, error: "user_not_found" },
          ],
        },
      })
      .mockRejectedValueOnce({ data: { error: "channel_not_found" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.invite("C123", ["U9"])).resolves.toEqual([
      { userId: "U9", error: "user_is_restricted" },
    ]);
    await expect(slack.invite("C123", ["U1", "U2", "U3"])).resolves.toEqual([
      { userId: "U3", error: "cant_invite" },
    ]);
    await expect(slack.invite("C123", ["U1", "U4"])).resolves.toEqual([
      { userId: "U4", error: "user_not_found" },
    ]);
    await expect(slack.invite("C123", ["U1"])).rejects.toMatchObject({
      code: "channel_not_found",
    });
  });

  it.each(["org_user_not_in_team", "invitee_cant_see_channel", "no_external_invite_permission"])(
    "returns an Enterprise Grid or Slack Connect user refused with %s",
    async (error) => {
      const web = fakeWebApi();
      web.conversations.invite.mockRejectedValueOnce({
        data: { error, errors: [{ user: "U5", ok: false, error }] },
      });
      const slack = createSlackGateway("unused", { web });

      await expect(slack.invite("C123", ["U5"])).resolves.toEqual([{ userId: "U5", error }]);
    },
  );

  it("lists channel members across pages", async () => {
    const web = fakeWebApi();
    web.conversations.members
      .mockResolvedValueOnce({ members: ["U1"], response_metadata: { next_cursor: "page-2" } })
      .mockResolvedValueOnce({ members: ["U2", "UBOT"], response_metadata: { next_cursor: "" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.members("C1")).resolves.toEqual(["U1", "U2", "UBOT"]);
    expect(web.conversations.members).toHaveBeenNthCalledWith(1, {
      channel: "C1",
      cursor: undefined,
      limit: 200,
    });
    expect(web.conversations.members).toHaveBeenNthCalledWith(2, {
      channel: "C1",
      cursor: "page-2",
      limit: 200,
    });
  });

  it("leaves a channel with the user's own token and reports the outcome", async () => {
    const web = fakeWebApi();
    const userLeave = vi.fn(async () => ({}));
    const tokensSeen: string[] = [];
    const slack = createSlackGateway("unused", {
      web,
      userWebFactory: (token) => {
        tokensSeen.push(token);
        return userWeb(userLeave);
      },
    });

    await expect(slack.leave("C1", "xoxp-u1")).resolves.toBe("left");
    expect(userLeave).toHaveBeenCalledWith({ channel: "C1" });
    expect(tokensSeen).toEqual(["xoxp-u1"]);
    expect(web.conversations.leave).not.toHaveBeenCalled();
  });

  it("treats not_in_channel as an idempotent leave and dead tokens as invalid", async () => {
    const web = fakeWebApi();
    const leave = vi
      .fn()
      .mockRejectedValueOnce({ data: { error: "not_in_channel" } })
      .mockRejectedValueOnce({ data: { error: "token_revoked" } })
      .mockRejectedValueOnce({ data: { error: "invalid_auth" } });
    const slack = createSlackGateway("unused", {
      web,
      userWebFactory: () => userWeb(leave),
    });

    await expect(slack.leave("C1", "t")).resolves.toBe("already_out");
    await expect(slack.leave("C1", "t")).resolves.toBe("invalid_token");
    await expect(slack.leave("C1", "t")).resolves.toBe("invalid_token");
  });

  it("propagates an unexpected leave error so the durable job can retry", async () => {
    const web = fakeWebApi();
    const leave = vi.fn().mockRejectedValue({ data: { error: "internal_error" } });
    const slack = createSlackGateway("unused", {
      web,
      userWebFactory: () => userWeb(leave),
    });
    await expect(slack.leave("C1", "t")).rejects.toBeTruthy();
  });

  it("finds an exact channel name across paginated public channels", async () => {
    const web = fakeWebApi();
    web.conversations.list
      .mockResolvedValueOnce({
        channels: [{ id: "C1", name: "similar-name" }],
        response_metadata: { next_cursor: "page-2" },
      })
      .mockResolvedValueOnce({
        channels: [{ id: "C2", name: "pr-unkey-api-1-deadbeef" }],
        response_metadata: { next_cursor: "" },
      });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.findChannelByName("pr-unkey-api-1-deadbeef")).resolves.toBe("C2");
    expect(web.conversations.list).toHaveBeenNthCalledWith(1, {
      cursor: undefined,
      exclude_archived: false,
      limit: 999,
      types: "public_channel",
    });
    expect(web.conversations.list).toHaveBeenNthCalledWith(2, {
      cursor: "page-2",
      exclude_archived: false,
      limit: 999,
      types: "public_channel",
    });
  });

  it("resolves a #shipped target: ids pass through, a miss is kept five minutes, a hit for good", async () => {
    const web = fakeWebApi();
    web.conversations.list
      .mockResolvedValueOnce({ channels: [], response_metadata: { next_cursor: "" } })
      .mockResolvedValue({
        channels: [{ id: "C77", name: "shipped" }],
        response_metadata: { next_cursor: "" },
      });
    let now = 1_000_000;
    const slack = createSlackGateway("unused", { web, now: () => now });

    await expect(slack.resolveChannel("C0SHIPPED")).resolves.toBe("C0SHIPPED");
    expect(web.conversations.list).not.toHaveBeenCalled();
    await expect(slack.resolveChannel("#shipped")).resolves.toBeUndefined();
    now += 5 * 60_000 - 1;
    await expect(slack.resolveChannel("#shipped")).resolves.toBeUndefined();
    expect(web.conversations.list).toHaveBeenCalledTimes(1);
    now += 1;
    await expect(slack.resolveChannel("#shipped")).resolves.toBe("C77");
    now += 60 * 60_000;
    await expect(slack.resolveChannel("#shipped")).resolves.toBe("C77");
    expect(web.conversations.list).toHaveBeenCalledTimes(2);
    expect(web.conversations.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ types: "public_channel" }),
    );
  });

  describe("listOpenChannels", () => {
    const page = (id: string, next: unknown = "") => ({
      channels: [{ id }],
      response_metadata: { next_cursor: next },
    });
    const rateLimited = (retryAfter: number) => ({
      code: ErrorCode.RateLimitedError,
      retryAfter,
    });
    const setup = () => {
      const web = fakeWebApi();
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const slack = createSlackGateway("unused", { web, sleep });
      const waits = () => sleep.mock.calls.map(([ms]) => ms);
      return { list: web.conversations.list, sleep, slack, waits };
    };

    it("pages through every open public channel at half the tier 2 rate", async () => {
      const { list, slack, waits } = setup();
      list
        .mockResolvedValueOnce(page("C1", "p2"))
        .mockResolvedValueOnce({ channels: [], response_metadata: { next_cursor: "p3" } })
        .mockResolvedValueOnce(page("C3"));

      await expect(slack.listOpenChannels({ maxCalls: 9 })).resolves.toEqual({
        open: new Set(["C1", "C3"]),
        outcome: "complete",
        calls: 3,
      });
      expect(waits()).toEqual([6_000, 6_000]);
      expect(list).toHaveBeenNthCalledWith(2, {
        cursor: "p2",
        exclude_archived: true,
        limit: 999,
        types: "public_channel",
      });
    });

    it("waits out a 429 mid-list and resumes from the same cursor", async () => {
      const { list, slack, waits } = setup();
      list
        .mockResolvedValueOnce(page("C1", "p2"))
        .mockRejectedValueOnce(rateLimited(42))
        .mockResolvedValueOnce(page("C2"));

      await expect(slack.listOpenChannels({ maxCalls: 9 })).resolves.toMatchObject({
        open: new Set(["C1", "C2"]),
        outcome: "complete",
        calls: 3,
      });
      expect(waits()).toContain(42_000);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "p2" }));
    });

    it("retries a page after a dropped connection", async () => {
      const { list, slack } = setup();
      list
        .mockResolvedValueOnce(page("C1", "p2"))
        .mockRejectedValueOnce(new Error("socket hang up"))
        .mockResolvedValueOnce(page("C2"));

      await expect(slack.listOpenChannels({ maxCalls: 9 })).resolves.toMatchObject({
        open: new Set(["C1", "C2"]),
        outcome: "complete",
      });
    });

    it.each<[string, (list: ReturnType<typeof setup>["list"]) => unknown, number]>([
      ["a connection that stays down", (l) => l.mockRejectedValue(new Error("hang up")), 4],
      ["a Retry-After beyond two minutes", (l) => l.mockRejectedValue(rateLimited(600)), 2],
      ["a repeated cursor", (l) => l.mockResolvedValue(page("C2", "p2")), 2],
      ["a cursor that is not a string", (l) => l.mockResolvedValue(page("C2", 7)), 2],
      [
        "a cursor Slack rejects",
        (l) => l.mockRejectedValue({ data: { error: "invalid_cursor" } }),
        2,
      ],
      ["a page without channels", (l) => l.mockResolvedValue({}), 2],
      ["a channel without an id", (l) => l.mockResolvedValue({ channels: [{}] }), 2],
    ])("reports failure, never a complete list, after %s", async (_name, breakList, calls) => {
      const { list, slack } = setup();
      list.mockResolvedValueOnce(page("C1", "p2"));
      breakList(list);

      const result = await slack.listOpenChannels({ maxCalls: 9 });

      expect(result).toMatchObject({ outcome: "failed", calls, err: expect.any(String) });
      expect(result.open.has("C1")).toBe(true);
    });

    it("treats an empty list as a failure", async () => {
      const { slack } = setup();
      await expect(slack.listOpenChannels({ maxCalls: 9 })).resolves.toMatchObject({
        outcome: "failed",
      });
    });

    it("stops at the call limit, counting rate-limited calls", async () => {
      const { list, slack } = setup();
      let n = 0;
      list.mockImplementation(async () => {
        n += 1;
        if (n === 2) throw rateLimited(1);
        return page(`C${n}`, `p${n}`);
      });

      await expect(slack.listOpenChannels({ maxCalls: 4 })).resolves.toMatchObject({
        outcome: "page_limit",
        calls: 4,
      });
      expect(list).toHaveBeenCalledTimes(4);
    });

    it("stops at once when aborted during a wait", async () => {
      const web = fakeWebApi();
      web.conversations.list
        .mockResolvedValueOnce(page("C1", "p2"))
        .mockRejectedValue(rateLimited(100));
      const slack = createSlackGateway("unused", { web });
      const stopping = new AbortController();
      setTimeout(() => stopping.abort(), 50);

      const started = performance.now();
      await expect(
        slack.listOpenChannels({ maxCalls: 9, signal: stopping.signal }),
      ).resolves.toMatchObject({ outcome: "aborted", calls: 1 });
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  it("rejects malformed channel-list responses instead of misidentifying recovery state", async () => {
    const web = fakeWebApi();
    web.conversations.list.mockResolvedValueOnce({ response_metadata: { next_cursor: "" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.findChannelByName("pr-unkey-api-1-deadbeef")).rejects.toThrow(
      "channels array",
    );
  });

  it("forwards threading, blocks, and the idempotency key and requires a timestamp", async () => {
    const web = fakeWebApi();
    const slack = createSlackGateway("unused", { web });
    const blocks = [{ type: "section" as const, text: { type: "mrkdwn" as const, text: "Hi" } }];

    await expect(
      postMessage(slack, {
        channel: "C123",
        text: "fallback",
        blocks,
        threadTs: "170000.1",
        clientMsgId: "54cf8f7e-071f-4bbc-a1fe-8c5b68d8b152",
      }),
    ).resolves.toEqual({ ts: "171234.5678" });
    expect(web.chat).toHaveBeenCalledWith("chat.postMessage", {
      channel: "C123",
      text: "fallback",
      blocks,
      thread_ts: "170000.1",
      client_msg_id: "54cf8f7e-071f-4bbc-a1fe-8c5b68d8b152",
      unfurl_links: false,
      unfurl_media: false,
    });

    web.chat.mockResolvedValueOnce({});
    await expect(postMessage(slack, { channel: "C999", text: "missing ts" })).rejects.toThrow(
      "chat.postMessage timestamp",
    );
  });

  it("authors a message as a Slack user via username + icon_url overrides", async () => {
    const web = fakeWebApi();
    const slack = createSlackGateway("unused", { web });

    await postMessage(slack, {
      channel: "C123",
      text: "fallback",
      username: "James Perkins",
      iconUrl: "https://slack/avatar.png",
    });
    expect(web.chat).toHaveBeenCalledWith(
      "chat.postMessage",
      expect.objectContaining({
        channel: "C123",
        username: "James Perkins",
        icon_url: "https://slack/avatar.png",
      }),
    );
  });

  it("falls back to a plain bot post when chat:write.customize is missing", async () => {
    const web = fakeWebApi();
    web.chat
      .mockRejectedValueOnce({ data: { error: "missing_scope", needed: "chat:write.customize" } })
      .mockResolvedValueOnce({ ts: "171234.5678" });
    const slack = createSlackGateway("unused", { web });

    await expect(
      postMessage(slack, { channel: "C123", text: "hi", username: "James" }),
    ).resolves.toEqual({ ts: "171234.5678" });
    expect(web.chat).toHaveBeenNthCalledWith(
      2,
      "chat.postMessage",
      expect.objectContaining({ channel: "C123", username: undefined, icon_url: undefined }),
    );
  });

  it("joins the channel and retries when a post hits not_in_channel", async () => {
    const web = fakeWebApi();
    web.chat
      .mockRejectedValueOnce({ data: { error: "not_in_channel" } })
      .mockResolvedValueOnce({ ts: "171234.5678" });
    const slack = createSlackGateway("unused", { web });

    await expect(postMessage(slack, { channel: "C123", text: "CI passed" })).resolves.toEqual({
      ts: "171234.5678",
    });
    expect(web.conversations.join).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.chat).toHaveBeenCalledTimes(2);
  });

  it("joins the channel and retries when an invite hits not_in_channel", async () => {
    const web = fakeWebApi();
    web.conversations.invite
      .mockRejectedValueOnce({ data: { error: "not_in_channel" } })
      .mockResolvedValueOnce({});
    const slack = createSlackGateway("unused", { web });

    await slack.invite("C123", ["U7"]);
    expect(web.conversations.join).toHaveBeenCalledWith({ channel: "C123" });
    expect(web.conversations.invite).toHaveBeenCalledTimes(2);
  });

  it("surfaces the missing scope from a Slack missing_scope error", async () => {
    const web = fakeWebApi();
    web.chat.mockRejectedValueOnce({
      data: {
        error: "missing_scope",
        needed: "channels:join",
        provided: "chat:write,channels:manage",
      },
    });
    const slack = createSlackGateway("unused", { web });

    await expect(postMessage(slack, { channel: "C123", text: "hi" })).rejects.toThrow(
      /missing_scope.*needed scope: channels:join.*provided scopes: chat:write,channels:manage/,
    );
  });

  it("rejects successful-looking responses that omit required identifiers", async () => {
    const web = fakeWebApi();
    web.conversations.create.mockResolvedValueOnce({});
    web.users.lookupByEmail.mockResolvedValueOnce({});
    const slack = createSlackGateway("unused", { web });

    await expect(slack.createChannel("pr-123")).rejects.toThrow("conversations.create channel ID");
    await expect(slack.lookupByEmail("person@example.com")).rejects.toThrow(
      "users.lookupByEmail user ID",
    );
  });

  it("treats already-in-state channel responses as idempotent successes", async () => {
    const web = fakeWebApi();
    web.conversations.archive.mockRejectedValueOnce({ data: { error: "already_archived" } });
    web.conversations.unarchive.mockRejectedValueOnce({ data: { error: "not_archived" } });
    web.conversations.invite.mockRejectedValueOnce({ data: { error: "already_in_channel" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.archive("C123")).resolves.toBeUndefined();
    await expect(slack.unarchive("C123")).resolves.toBeUndefined();
    await expect(slack.invite("C123", ["U123"])).resolves.toEqual([]);
  });

  it("recognizes Slack v8 rate-limit errors and honors a bounded Retry-After", async () => {
    const web = fakeWebApi();
    const rateLimitError = {
      code: ErrorCode.RateLimitedError,
      retryAfter: 2,
    };
    web.chat.mockRejectedValueOnce(rateLimitError).mockResolvedValueOnce({ ts: "171234.5678" });
    const sleep = vi.fn(async () => {});
    const slack = createSlackGateway("unused", { web, sleep });

    await expect(postMessage(slack, { channel: "C123", text: "hello" })).resolves.toEqual({
      ts: "171234.5678",
    });
    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(web.chat).toHaveBeenCalledTimes(2);
  });

  it("returns long rate-limit delays to the durable job without sleeping on its lease", async () => {
    const web = fakeWebApi();
    const rateLimitError = {
      code: ErrorCode.RateLimitedError,
      retryAfter: 30,
    };
    web.chat.mockRejectedValue(rateLimitError);
    const sleep = vi.fn(async () => {});
    const slack = createSlackGateway("unused", { web, sleep });

    const rejection = postMessage(slack, { channel: "C123", text: "hello" });
    await expect(rejection).rejects.toBeInstanceOf(Retry);
    await expect(rejection).rejects.toMatchObject({
      retryAfterMs: 30_000,
    });
    expect(sleep).not.toHaveBeenCalled();
    expect(web.chat).toHaveBeenCalledOnce();
  });

  it("spaces posts to every channel for a minute after a rate limit, and only then", async () => {
    const web = fakeWebApi();
    let clock = 1_000_000;
    const sleep = async (ms: number) => {
      clock += ms;
    };
    const slack = createSlackGateway("unused", { web, sleep, now: () => clock });
    const sentAt: number[] = [];
    const send = async () => {
      sentAt.push(clock);
      return { ts: "171234.5678" };
    };
    const postToFour = async (group: string) => {
      sentAt.length = 0;
      const start = clock;
      for (const n of [1, 2, 3, 4]) {
        await postMessage(slack, { channel: `${group}${n}`, text: "hello" });
      }
      return sentAt.map((at) => at - start);
    };
    web.chat.mockImplementation(send);
    expect(await postToFour("A")).toEqual([0, 0, 0, 0]);

    web.chat.mockRejectedValueOnce({ code: ErrorCode.RateLimitedError, retryAfter: 30 });
    await expect(postMessage(slack, { channel: "B", text: "hello" })).rejects.toBeInstanceOf(Retry);
    expect(await postToFour("C")).toEqual([0, 250, 500, 750]);

    clock += 60_000;
    expect(await postToFour("D")).toEqual([0, 0, 0, 0]);
  });
});

describe("Slack user lookup", () => {
  it("returns undefined only when Slack reports users_not_found", async () => {
    const web = fakeWebApi();
    web.users.lookupByEmail.mockRejectedValueOnce({ data: { error: "users_not_found" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.lookupByEmail("nobody@example.com")).resolves.toBe(undefined);
  });

  it("rethrows authentication and transport failures", async () => {
    const web = fakeWebApi();
    web.users.lookupByEmail
      .mockRejectedValueOnce({ data: { error: "invalid_auth" } })
      .mockRejectedValueOnce(new Error("socket hang up"));
    const slack = createSlackGateway("unused", { web });

    await expect(slack.lookupByEmail("person@example.com")).rejects.toMatchObject({
      code: "invalid_auth",
    });
    await expect(slack.lookupByEmail("person@example.com")).rejects.toMatchObject({
      code: "no_response",
      message: "socket hang up",
    });
  });

  it("prefers display_name, then real_name, for a user's name", async () => {
    const web = fakeWebApi();
    web.users.info
      .mockResolvedValueOnce({
        user: { real_name: "James Perkins", profile: { display_name: "jperkins" } },
      })
      .mockResolvedValueOnce({
        user: { real_name: "James Perkins", profile: { display_name: "" } },
      });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.profile("U7")).resolves.toEqual({ name: "jperkins" });
    await expect(slack.profile("U8")).resolves.toEqual({ name: "James Perkins" });
    expect(web.users.info).toHaveBeenCalledWith({ user: "U7" });
  });

  it("reads a user's profile at most once per five minutes, and never keeps a failure", async () => {
    const web = fakeWebApi();
    web.users.info
      .mockRejectedValueOnce({ data: { error: "invalid_auth" } })
      .mockResolvedValueOnce({ user: { profile: { display_name: "flo" } } })
      .mockResolvedValueOnce({ user: { profile: { display_name: "Flo" } } });
    let now = 1_000_000;
    const slack = createSlackGateway("unused", { web, now: () => now });

    await expect(slack.profile("U7")).rejects.toMatchObject({ code: "invalid_auth" });
    await expect(slack.profile("U7")).resolves.toEqual({ name: "flo" });
    now += 5 * 60_000 - 1;
    await expect(slack.profile("U7")).resolves.toEqual({ name: "flo" });
    expect(web.users.info).toHaveBeenCalledTimes(2);
    now += 1;
    await expect(slack.profile("U7")).resolves.toEqual({ name: "Flo" });
    expect(web.users.info).toHaveBeenCalledTimes(3);
  });

  it("remembers an email with no Slack user for five minutes", async () => {
    const web = fakeWebApi();
    web.users.lookupByEmail
      .mockRejectedValueOnce({ data: { error: "users_not_found" } })
      .mockResolvedValueOnce({ user: { id: "U9" } });
    let now = 1_000_000;
    const slack = createSlackGateway("unused", { web, now: () => now });

    await expect(slack.lookupByEmail("new@example.com")).resolves.toBeUndefined();
    await expect(slack.lookupByEmail("new@example.com")).resolves.toBeUndefined();
    expect(web.users.lookupByEmail).toHaveBeenCalledTimes(1);
    now += 5 * 60_000;
    await expect(slack.lookupByEmail("new@example.com")).resolves.toBe("U9");
  });

  it("returns undefined for an unknown user but rethrows other errors", async () => {
    const web = fakeWebApi();
    web.users.info
      .mockRejectedValueOnce({ data: { error: "user_not_found" } })
      .mockRejectedValueOnce({ data: { error: "invalid_auth" } });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.profile("U0")).resolves.toBeUndefined();
    await expect(slack.profile("U1")).rejects.toMatchObject({ code: "invalid_auth" });
  });

  it("resolves a profile name and avatar for authoring comments as the user", async () => {
    const web = fakeWebApi();
    web.users.info.mockResolvedValueOnce({
      user: { profile: { display_name: "James", image_72: "https://slack/img72.png" } },
    });
    const slack = createSlackGateway("unused", { web });

    await expect(slack.profile("U7")).resolves.toEqual({
      name: "James",
      iconUrl: "https://slack/img72.png",
    });
  });
});
