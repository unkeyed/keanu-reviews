import { describe, expect, it } from "vitest";
import { ciCommandHelp, parseCiCommandArgs, parseCommentCommand } from "./commands.ts";

describe("parseCommentCommand", () => {
  it.each([
    ["/keanu deploy", "deploy"],
    ["/keanu bump-sdk", "bump-sdk"],
    ["  /KEANU   Deploy  \r\nplease, it's a draft", "deploy"],
    ["\n\n/keanu bump-sdk\n", "bump-sdk"],
  ])("runs the command on the first line: %j", (body, name) => {
    expect(parseCommentCommand(body)).toEqual({ kind: "run", name });
  });

  it.each(["/keanu", "/keanu help", "/keanu ship-it", "/keanu deploy now"])(
    "asks for help when the command is missing or unknown: %j",
    (body) => {
      expect(parseCommentCommand(body)).toEqual({ kind: "help" });
    },
  );

  it.each([
    "LGTM",
    "please /keanu deploy",
    "> /keanu deploy",
    "`/keanu deploy`",
    "/keanudeploy",
    "first line\n/keanu deploy",
    "",
  ])("is not a command: %j", (body) => {
    expect(parseCommentCommand(body)).toBeUndefined();
  });
});

describe("parseCiCommandArgs", () => {
  it("reads the text Slack sends after the slash command", () => {
    expect(parseCiCommandArgs(" deploy ")).toEqual({ kind: "run", name: "deploy" });
    expect(parseCiCommandArgs("")).toEqual({ kind: "help" });
    expect(parseCiCommandArgs("toString")).toEqual({ kind: "help" });
  });
});

describe("ciCommandHelp", () => {
  it("lists every command with its usage", () => {
    expect(ciCommandHelp().map((c) => c.usage)).toEqual(["/keanu deploy", "/keanu bump-sdk"]);
  });
});
