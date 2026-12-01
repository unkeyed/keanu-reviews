interface CiCommandSpec {
  /** `repository_dispatch` event type the CI workflow listens for. */
  eventType: string;
  /** Help text, read after the command. */
  summary: string;
  /** What the requester asked CI to do, read after "asked CI to". */
  request: string;
}

export const CI_COMMANDS = {
  deploy: {
    eventType: "keanu.deploy-preview",
    summary: "deploys a Vercel preview of the apps this PR changes.",
    request: "deploy a preview of this PR",
  },
  "bump-sdk": {
    eventType: "keanu.bump-sdk",
    summary: "regenerates the dashboard SDK and pushes a commit to this PR's branch.",
    request: "regenerate the dashboard SDK on this PR's branch",
  },
} as const satisfies Record<string, CiCommandSpec>;

export type CiCommandName = keyof typeof CI_COMMANDS;

export const CI_COMMAND_NAMES = Object.keys(CI_COMMANDS) as [CiCommandName, ...CiCommandName[]];

export const KEANU_SLASH_COMMAND = "/keanu";

export type CiCommandParse = { kind: "run"; name: CiCommandName } | { kind: "help" };

const isCiCommandName = (name: string): name is CiCommandName => Object.hasOwn(CI_COMMANDS, name);

/** The words after `/keanu`: exactly one known command runs it, anything else asks for help. */
export function parseCiCommandArgs(text: string): CiCommandParse {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const [name, ...rest] = words;
  if (name && rest.length === 0 && isCiCommandName(name)) return { kind: "run", name };
  return { kind: "help" };
}

const COMMENT_COMMAND = /^\/keanu(?:\s+(.*))?$/i;

/** A comment is a command only when its first line starts with `/keanu`. */
export function parseCommentCommand(body: string): CiCommandParse | undefined {
  const firstLine = body.trimStart().split(/\r?\n/, 1)[0] ?? "";
  const match = COMMENT_COMMAND.exec(firstLine.trim());
  return match ? parseCiCommandArgs(match[1] ?? "") : undefined;
}

export const ciCommandHelp = (): { usage: string; summary: string }[] =>
  CI_COMMAND_NAMES.map((name) => ({
    usage: `${KEANU_SLASH_COMMAND} ${name}`,
    summary: CI_COMMANDS[name].summary,
  }));
