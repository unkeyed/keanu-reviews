import { describe, expect, it } from "vitest";
import type { PrId } from "#lib";
import {
  type EffectKey,
  type Message,
  cleanGithubMarkdown,
  extractEmbeddedImages,
  githubToMrkdwn,
  keys,
  render,
  sanitizeMrkdwn,
} from "./catalog.ts";

describe("cleanGithubMarkdown", () => {
  it("strips a Pullfrog-style body down to the human-readable review", () => {
    const body = [
      "No critical issues — one documentation-contract mismatch remains inline.",
      "",
      "**Reviewed changes** Reviewed the portal identifier changes.",
      "",
      "<!--",
      "Pullfrog review metadata. These findings were written against 6291898ece;",
      "- Mode: IncrementalReview",
      "-->",
      "",
      "<!-- PULLFROG_DIVIDER_DO_NOT_REMOVE_PLZ -->",
      '<sup><a href="https://pullfrog.com"><picture><source media="(prefers-color-scheme: dark)" srcset="https://pullfrog.com/logos/frog-white.png"><img src="https://pullfrog.com/logos/frog.png" width="9px"></picture></a>&nbsp;&nbsp; | Fix all → | Using GPT</sup>',
    ].join("\n");

    const out = cleanGithubMarkdown(body);
    expect(out).toContain("No critical issues");
    expect(out).toContain("**Reviewed changes**");
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("PULLFROG_DIVIDER");
    expect(out).not.toContain("<sup>");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("pullfrog.com/logos");
    expect(out).not.toContain("&nbsp;");
    expect(out).not.toContain("Using GPT");
  });

  it("keeps the link text when unwrapping an <a> tag", () => {
    expect(cleanGithubMarkdown('see <a href="https://x.com">the docs</a> now')).toBe(
      "see the docs now",
    );
  });

  it("returns empty for a body that is only metadata/footer", () => {
    expect(cleanGithubMarkdown("<!-- only metadata -->\n<sup>footer</sup>")).toBe("");
  });

  it("leaves ordinary markdown untouched", () => {
    const md = "**bold** and a list:\n- one\n- two";
    expect(cleanGithubMarkdown(md)).toBe(md);
  });

  it("strips markdown image syntax from the text (shown as image blocks instead)", () => {
    expect(cleanGithubMarkdown("see this ![a screenshot](https://x.com/a.png) here")).toBe(
      "see this  here",
    );
  });
});

describe("extractEmbeddedImages", () => {
  it("pulls markdown image url + alt text", () => {
    expect(extractEmbeddedImages("look ![the diff](https://img.example.com/a.png)")).toEqual([
      { url: "https://img.example.com/a.png", alt: "the diff" },
    ]);
  });

  it("pulls an HTML <img> src and alt", () => {
    expect(
      extractEmbeddedImages('<img alt="chart" src="https://img.example.com/b.jpg" width="40">'),
    ).toEqual([{ url: "https://img.example.com/b.jpg", alt: "chart" }]);
  });

  it("pulls a bare image-file URL and trims trailing punctuation", () => {
    expect(extractEmbeddedImages("(see https://img.example.com/c.gif).")).toEqual([
      { url: "https://img.example.com/c.gif", alt: "image" },
    ]);
  });

  it("ignores non-image bare URLs and de-dupes across forms", () => {
    const body =
      "docs https://example.com/page ![x](https://img.example.com/a.png) https://img.example.com/a.png";
    expect(extractEmbeddedImages(body)).toEqual([
      { url: "https://img.example.com/a.png", alt: "x" },
    ]);
  });

  it("skips malformed / non-http URLs and caps the count", () => {
    expect(extractEmbeddedImages("![bad](javascript:alert(1).png)")).toEqual([]);
    const many = Array.from({ length: 8 }, (_, i) => `![n](https://img.example.com/${i}.png)`).join(
      " ",
    );
    expect(extractEmbeddedImages(many)).toHaveLength(5);
    expect(extractEmbeddedImages(many, 2)).toHaveLength(2);
  });

  it("defaults alt text to 'image' when none is given", () => {
    expect(extractEmbeddedImages("![](https://img.example.com/d.webp)")[0]?.alt).toBe("image");
  });
});

describe("extractEmbeddedImages on unusual img tags", () => {
  const x = "https://x/";
  it.each([
    ["a value holding >", `<img src="${x}a>b">`, [`${x}a>b`]],
    ["a value holding <", `<img src="${x}a<b" alt="q">`, [`${x}a<b`]],
    ["single quotes", `<img alt='q' src='${x}a'>`, [`${x}a`]],
    ["mixed quotes", `<img src="${x}a'>`, [`${x}a`]],
    ["several src attributes", `<img src="${x}a" src="${x}b">`, [`${x}a`]],
    ["an empty src before a real one", `<img src="" src="${x}b">`, [`${x}b`]],
    ["a later src that spans a bracket", `<img src="${x}a" src="${x}b<c">`, [`${x}b<c`]],
    ["an earlier src when a later one spans >", `<img src="${x}a" src="${x}b>c">`, [`${x}a`]],
    ["a data-src attribute", `<img data-src="${x}a">`, [`${x}a`]],
    ["an unclosed tag", `<img src="${x}a"`, []],
    ["an unclosed tag before a good one", `<img src="${x}a" <img src="${x}b">`, [`${x}b`]],
  ])("reads %s", (_name, body, urls) => {
    expect(extractEmbeddedImages(body).map((image) => image.url)).toEqual(urls);
  });
});

describe("GitHub body parsing on hostile input", () => {
  const hostile = (unit: string, tail = "") =>
    unit.repeat(Math.floor((65_536 - tail.length) / unit.length)) + tail;
  const bodies: [string, string][] = [
    ["unclosed img tags", hostile('<img src="')],
    ["many src attributes in an unclosed img tag", `<img ${'src="a" '.repeat(20_000)}`],
    ["many src attributes before another tag", `<img ${'src="a" '.repeat(20_000)}<b>`],
    ["unclosed markdown images", hostile("![a](")],
    ["unclosed alt text", hostile("![")],
    ["unclosed links", hostile("<a ")],
    ["unclosed tags", hostile("<b")],
    ["unclosed comments", hostile("<!--")],
    ["comments closed only at the end", hostile("<!--", "-->")],
    ["unclosed sup blocks", hostile("<sup>")],
    ["sup blocks closed only at the end", hostile("<sup>", "</sup>")],
    ["trailing spaces without a newline", hostile(" ", "x")],
    ["a long run of spaces before a newline", hostile(" \t", "\n")],
    ["spaces before every newline", hostile("  \n")],
    ["a URL ending in punctuation runs", `https://x/${hostile(")", "a")}`],
  ];

  it.each(bodies)("handles %s in well under a second", (_name, body) => {
    const start = performance.now();
    cleanGithubMarkdown(body);
    extractEmbeddedImages(body);
    expect(performance.now() - start).toBeLessThan(250);
  });

  // Some bodies are only 2 KB: a cubic pattern would hang the test run on 64 KB instead of failing.
  const spaces = (length: number) => " ".repeat(length);
  it.each([
    ...bodies,
    ["an unclosed summary before a long space run", `<summary>${spaces(2_048)}x`],
    ["an unclosed summary before many blank lines", `<summary>${"\n".repeat(2_048)}x`],
    ["a closed summary around a long space run", `<summary>a${spaces(65_536)}b</summary>`],
    ["unclosed summaries", hostile("<summary>")],
    ["a heading with a long space run", `# a${spaces(65_536)}b`],
    ["a quoted heading with a long space run", `> # a${spaces(65_536)}b`],
    ["a heading with a stray carriage return", `# ${spaces(2_048)}a\rb`],
    ["a heading of many hashes", hostile("# ", "x")],
  ])("converts %s to mrkdwn without stalling", (_name, body) => {
    const start = performance.now();
    githubToMrkdwn(body);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("sanitizeMrkdwn (KTD11)", () => {
  it("neutralizes a broadcast control sequence", () => {
    const out = sanitizeMrkdwn("ship it <!channel> now");
    expect(out).not.toContain("<!channel>");
    expect(out).toContain("&lt;!channel&gt;");
  });

  it("escapes link-injection angle brackets", () => {
    expect(sanitizeMrkdwn("<https://evil|click>")).toBe("&lt;https://evil|click&gt;");
  });
});

type Block = { type: string; text?: { text: string }; elements?: { text: string }[] };
const blocksOf = (message: Message) => render(message).blocks as Block[];

describe("render review_comment", () => {
  const comment = (over: Partial<Extract<Message, { kind: "review_comment" }>> = {}): Message => ({
    kind: "review_comment",
    path: "a.ts",
    line: 5,
    body: "look here <!channel>",
    url: "https://github.com/o/r/blob/sha/a.ts#L5",
    label: "flo",
    images: [],
    ...over,
  });

  it("quotes a sanitized body and adds an Open-at-line context row", () => {
    const blocks = blocksOf(comment());
    expect(JSON.stringify(blocks)).not.toContain("<!channel>");
    expect(blocks[0]?.text?.text).toBe("> look here &lt;!channel&gt;");
    expect(blocks[1]?.elements?.[0]?.text).toBe(
      "<https://github.com/o/r/blob/sha/a.ts#L5|Open> · `a.ts:5` · by flo",
    );
    expect(render(comment()).text).toBe("New review comment on a.ts:5");
  });

  it("drops the line when there is none and the label when the post shows the author", () => {
    const blocks = blocksOf(comment({ line: null, label: undefined }));
    expect(blocks[1]?.elements?.[0]?.text).toBe(
      "<https://github.com/o/r/blob/sha/a.ts#L5|Open> · `a.ts`",
    );
  });

  it("escapes a hostile label instead of passing markup through", () => {
    const blocks = blocksOf(comment({ label: "<@U1>" }));
    expect(blocks[1]?.elements?.[0]?.text).toContain("· by &lt;@U1&gt;");
  });

  it("enforces the section limit after quote prefixes are rendered", () => {
    const blocks = blocksOf(comment({ body: "x\n".repeat(2_000), label: "safe-user" }));
    expect(blocks[0]?.text?.text?.length).toBeLessThanOrEqual(3_000);
  });

  it("carries the images through for the gateway to append", () => {
    const images = [{ kind: "link" as const, sourceUrl: "https://gh/a", alt: "a" }];
    expect(render(comment({ images })).images).toEqual(images);
  });
});

describe("githubToMrkdwn", () => {
  const pullfrog = [
    "Readers target `unkey`. See [the CLI docs](https://example.com/a_(b)#L1).",
    "",
    "<details><summary>Technical details</summary>",
    "",
    "````markdown",
    "# Keep the server name",
    "- `a.mdx:18` — uses <unkey> & more",
    "```",
    "````",
    "",
    "</details>",
  ].join("\n");

  it("turns a fence of any length into a Slack code block, outside the quote", () => {
    expect(githubToMrkdwn(pullfrog, { quote: true })).toBe(
      [
        "> Readers target `unkey`. See <https://example.com/a_(b)#L1|the CLI docs>.",
        "> ",
        "> *Technical details*",
        "```",
        "# Keep the server name",
        "- `a.mdx:18` — uses &lt;unkey&gt; &amp; more",
        "ˋˋˋ",
        "```",
      ].join("\n"),
    );
  });

  it("runs an unclosed fence to the end of the body", () => {
    expect(githubToMrkdwn("intro\n~~~\ncode")).toBe("intro\n```\ncode\n```");
  });

  it("rewrites headings, emphasis, bullets, alerts and quotes into Slack syntax", () => {
    const body = [
      "> [!IMPORTANT]",
      "> Watch **this**.",
      "## Summary",
      "- *one* and __two__",
      "* ~~three~~",
    ].join("\n");
    expect(githubToMrkdwn(body)).toBe(
      ["> *Important*", "> Watch *this*.", "*Summary*", "• _one_ and *two*", "• ~three~"].join(
        "\n",
      ),
    );
  });

  it("leaves inline code alone and keeps hostile text escaped", () => {
    expect(githubToMrkdwn("`**x**` <!channel> [a|b](https://e.com/?q=1&r=2)")).toBe(
      "`**x**` &lt;!channel&gt; <https://e.com/?q=1&amp;r=2|a¦b>",
    );
  });

  it.each([
    ["<summary> \n a  b \n </summary>", "*a  b*"],
    ["<SUMMARY>a</Summary>", "*a*"],
    ["<summary>$1 $&</summary>", "*$1 $&amp;*"],
    ["<summary>a</summary><summary> b", "*a*\n b"],
    ["<summary> a <summary> b </summary>", "*a  b*"],
  ])("renders the summary %j", (body, expected) => {
    expect(githubToMrkdwn(body)).toBe(expected);
  });

  it.each([
    ["##  a  b  ##", "*a  b*"],
    ["# a # ##", "*a #*"],
    ["# a#", "*a#*"],
    ["# ##", "*##*"],
    ["# a \r ##", "*a*"],
    ["# a\rb", "# a\rb"],
    ["# a\u2028b", "# a\u2028b"],
    ["#a", "#a"],
    ["####### a", "####### a"],
  ])("renders the heading %j", (body, expected) => {
    expect(githubToMrkdwn(body)).toBe(expected);
  });

  it("only links http(s) targets", () => {
    expect(githubToMrkdwn("[x](javascript:alert(1))")).toBe("[x](javascript:alert(1))");
  });

  it("closes a code block that the section limit cuts through", () => {
    const body = `\`\`\`\n${"x\n".repeat(2_000)}\`\`\``;
    const blocks = blocksOf({
      kind: "review",
      authorLogin: "a",
      state: "commented",
      body,
      url: "u",
      images: [],
    });
    const text = blocks[1]?.text?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(3_000);
    expect(text.endsWith("\n```")).toBe(true);
  });
});

describe("render", () => {
  const pr = {
    repo: "unkey/api",
    number: 7,
    title: "Fix <b> & stuff",
    url: "https://github.com/unkey/api/pull/7",
    authorLogin: "oz",
    headRef: "feat`x",
    baseRef: "main",
  };

  it("escapes every name and title it shows", () => {
    expect(blocksOf({ kind: "root", pr })[0]?.text?.text).toBe(
      "🔀 *<https://github.com/unkey/api/pull/7|PR #7>* — Fix &lt;b&gt; &amp; stuff\noz wants to merge into `main` from `featˋx`",
    );
    expect(
      blocksOf({ kind: "author_invite", authorLogin: "oz", authorLabel: "<!here>" })[0]?.text?.text,
    ).toBe("👤 Opened by &lt;!here&gt;");
    expect(
      blocksOf({ kind: "review_request", reviewerLogin: "dave", reviewerLabel: "Dave <x>" })[0]
        ?.text?.text,
    ).toBe("👀 Review requested from Dave &lt;x&gt;");
    expect(blocksOf({ kind: "shipped", pr, authorLabel: "Oz" })[0]?.text?.text).toBe(
      "🚢 *<https://github.com/unkey/api/pull/7|unkey/api#7> Fix &lt;b&gt; &amp; stuff* has shipped — by Oz",
    );
  });

  it("marks an unlinked reviewer and pings only on reminders", () => {
    expect(blocksOf({ kind: "review_request", reviewerLogin: "dave" })[0]?.text?.text).toBe(
      "👀 Review requested from `dave` _(no linked Slack user — /link-github to fix)_",
    );
    expect(blocksOf({ kind: "reminder", reviewer: "U9", hours: 12 })[0]?.text?.text).toBe(
      "⏰ <@U9> — this PR has been waiting ~12h for your review.",
    );
    expect(blocksOf({ kind: "reminder", hours: 12 })[0]?.text?.text).toContain(
      "the requested reviewer",
    );
  });

  it("states a lifecycle change and a review verdict", () => {
    expect(
      blocksOf({ kind: "lifecycle", pr, action: "closed", state: "merged" })[0]?.text?.text,
    ).toBe(
      "*<https://github.com/unkey/api/pull/7|#7 Fix &lt;b&gt; &amp; stuff>* — `merged` · by oz",
    );
    const review = render({
      kind: "review",
      authorLogin: "flo",
      state: "approved",
      body: "",
      url: "https://r",
      label: "Flo",
      images: [],
    });
    expect(review.text).toBe("Review approved by flo");
    expect(review.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "<https://r|✅ approved> by Flo" } },
    ]);
  });
});

describe("effect keys", () => {
  it("writes the kind and ref that existing messages rows dedupe on", () => {
    const pr = "unkey/api#7" as PrId;
    const written = {
      root: keys.root(pr),
      authorInvite: keys.authorInvite(pr, 100),
      lifecycle: keys.lifecycle(pr, "closed", "merged", "abc", "2026-08-11T12:00:00Z"),
      reviewComment: keys.reviewComment(pr, 11),
      issueComment: keys.issueComment(pr, 12),
      review: keys.review(pr, 13),
      reviewRequest: keys.reviewRequest(pr, 7, 2),
      reminder: keys.reminder(pr, 7, 3),
      shipped: keys.shipped(pr),
    } satisfies Record<keyof typeof keys, EffectKey>;

    expect(written).toEqual({
      root: { prId: pr, kind: "root", ref: "root" },
      authorInvite: { prId: pr, kind: "author_invite", ref: "100" },
      lifecycle: { prId: pr, kind: "lifecycle", ref: "closed:merged:abc:2026-08-11T12:00:00Z" },
      reviewComment: { prId: pr, kind: "review_comment", ref: "11" },
      issueComment: { prId: pr, kind: "issue_comment", ref: "12" },
      review: { prId: pr, kind: "review", ref: "13" },
      reviewRequest: { prId: pr, kind: "invite", ref: "7:2" },
      reminder: { prId: pr, kind: "reminder", ref: "7:3" },
      shipped: { prId: pr, kind: "shipped", ref: "shipped" },
    });
  });
});
