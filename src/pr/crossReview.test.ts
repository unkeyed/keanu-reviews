import { describe, expect, it } from "vitest";
import {
  authoringFamilies,
  crossReviewBody,
  mentionsPullfrog,
  pickReviewer,
} from "./crossReview.ts";

const template = (declared: string, around = { before: "", after: "" }) => `## Summary
Adds a cache. ${around.before}

## Agent or tool used
<!-- Name the agent or tool that wrote most of this PR, e.g. Claude Code or Codex. -->
_e.g. Cursor agent, Claude Code, none._

${declared}

## Testing
Unit tests. ${around.after}
`;

const flagFor = (body: string) => pickReviewer(authoringFamilies(body))?.flag;

describe("cross-model reviewer", () => {
  it("reads the model section of the unkey PR template", () => {
    const body = `## Why
A test

## What model was used for the work?
Opus 5.5

## Checklist
- [ ] CI is green
`;
    expect([...authoringFamilies(body)]).toEqual(["claude"]);
    expect(flagFor(body)).toBe("--codex");
    expect(flagFor(body.replace("Opus 5.5", "Codex"))).toBe("--opus");
  });

  it.each([
    ["Claude Code", "--codex", "claude"],
    ["claude opus 4.5", "--codex", "claude"],
    ["Anthropic Sonnet", "--codex", "claude"],
    ["Codex", "--opus", "codex"],
    ["GPT-5 via ChatGPT", "--opus", "codex"],
    ["OpenAI codex cli", "--opus", "codex"],
    ["Grok", "--codex", "grok"],
    ["xAI grok-code", "--codex", "grok"],
    ["none", "--codex", ""],
    ["Cursor agent", "--codex", ""],
    ["Amp", "--codex", ""],
  ])("a PR written with %s is reviewed with %s", (declared, flag, family) => {
    expect([...authoringFamilies(template(declared))]).toEqual(family ? [family] : []);
    expect(flagFor(template(declared))).toBe(flag);
  });

  it("does not read the template's placeholder line or comment as a declaration", () => {
    expect(authoringFamilies(template(""))).toEqual(new Set());
    expect(flagFor(template(""))).toBe("--codex");
    expect(flagFor(template("**e.g. Claude Code**\n\nCodex"))).toBe("--opus");
  });

  it.each([
    ["## Agent or tool used ##", true],
    ["  ##\t Agent or tool used # \t#", true],
    ["##Agent or tool used", false],
    ["####### Agent or tool used", false],
    ["## # Agent or tool used", false],
    ["## \u00a0Agent or tool used", false],
    ["## Agent or tool used\rnow", false],
  ])("reads %j as the model heading: %s", (heading, isHeading) => {
    expect(authoringFamilies(`${heading}\nCodex`).has("codex")).toBe(isHeading);
  });

  it.each(["##", "## ##", "#######"])("ends the model section at the empty heading %j", (line) => {
    expect(authoringFamilies(`## Agent or tool used\n${line}\nCodex`)).toEqual(new Set());
  });

  // One heading is only 2 KB: a cubic pattern would hang the test run on 64 KB instead of failing.
  const spaces = (length: number) => " ".repeat(length);
  it.each([
    ["a long space run", `${spaces(65_536)}x`],
    ["a heading with a long space run", `# a${spaces(65_536)}b`],
    ["a heading with a stray carriage return", `# ${spaces(2_048)}a\rb`],
    ["a heading of many hashes", `${"# ".repeat(32_768)}x`],
    ["a long emphasis run", `${"_*".repeat(32_768)}x`],
  ])("reads a model section holding %s without stalling", (_name, line) => {
    const start = performance.now();
    authoringFamilies(`## Agent or tool used\n${line}`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("ignores model names outside the agent section", () => {
    const body = template("Cursor agent", {
      before: "Inspired by a Claude chat.",
      after: "Also ran a Codex review.",
    });
    expect(authoringFamilies(body)).toEqual(new Set());
  });

  it("falls back to Codex when the PR has no agent section", () => {
    expect(flagFor("Fixes a typo that Claude found.")).toBe("--codex");
    expect(flagFor("")).toBe("--codex");
  });

  it("finds the section at any heading level and case", () => {
    expect(flagFor("### AGENT OR TOOL USED:\nCodex\n### Notes\nclaude")).toBe("--opus");
    expect(flagFor("# Agent or tool used\r\nGPT\r\n")).toBe("--opus");
  });

  it("picks the first family that wrote none of a multi-agent PR", () => {
    expect(flagFor(template("Claude Code and Codex"))).toBe("--grok");
    expect(flagFor(template("Codex, then Grok"))).toBe("--opus");
    expect(flagFor(template("Claude, Codex and Grok"))).toBeUndefined();
  });

  it("does not match model names inside other words", () => {
    expect(authoringFamilies(template("Copus, Groken, Codexify"))).toEqual(new Set());
  });
});

describe("mentionsPullfrog", () => {
  it.each([
    ["@pullfrog review this", true],
    ["Please ask @Pullfrog.", true],
    ["(@pullfrog --codex)", true],
    ["Run `@pullfrog review` after merging", false],
    ["```\n@pullfrog review\n```\nnothing else", false],
    ["~~~sh\n@pullfrog\n~~~", false],
    ["mail ops@pullfrog.com", false],
    ["ping @pullfrog-bot", false],
    ["no mention", false],
  ])("%j -> %s", (body, expected) => {
    expect(mentionsPullfrog(body)).toBe(expected);
  });

  it("still sees a mention after a closed code fence", () => {
    expect(mentionsPullfrog("```\ncode\n```\n@pullfrog review")).toBe(true);
  });
});

describe("crossReviewBody", () => {
  it("opens with the Pullfrog mention and flag, then says why", () => {
    const families = authoringFamilies(template("Claude Code"));
    const reviewer = pickReviewer(families);
    if (!reviewer) throw new Error("expected a reviewer");
    const body = crossReviewBody(families, reviewer);
    expect(body.split("\n")[0]).toBe("@pullfrog review --codex");
    expect(body).toContain("written with Claude");
    expect(body).toContain("Codex");
  });

  it("says the default reviewer was used when no agent is declared", () => {
    const reviewer = pickReviewer(new Set());
    if (!reviewer) throw new Error("expected a reviewer");
    const body = crossReviewBody(new Set(), reviewer);
    expect(body.split("\n")[0]).toBe("@pullfrog review --codex");
    expect(body).toContain("by default");
  });
});
