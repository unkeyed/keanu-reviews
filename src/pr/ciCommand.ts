import {
  CI_COMMANDS,
  type CiCommandParse,
  type GithubActor,
  type IssueCommentEvent,
  KEANU_SLASH_COMMAND,
  ciCommandHelp,
} from "#events";
import type {
  PullRequestSnapshot,
  PullRequestSnapshotFetcher,
  RepositoryDispatcher,
  WriteAccessFetcher,
} from "#github";
import { Retry } from "#lib";
import { type CiCommandOutcome, keys } from "#slack";
import type { PrDeps } from "./converge.ts";
import { session } from "./session.ts";
import { findByRepoNumber } from "./store.ts";

export interface CiCommands {
  /** Lowercase `owner/repo` names whose CI listens for Keanu's dispatches. */
  repos: ReadonlySet<string>;
  dispatch: RepositoryDispatcher;
  fetchSnapshot: PullRequestSnapshotFetcher;
  fetchWriteAccess: WriteAccessFetcher;
}

export interface CiCommandRequest {
  repo: string;
  number: number;
  command: CiCommandParse;
  /** GitHub login CI credits with the run. */
  requestedBy: string;
  /**
   * Where the command was typed. A PR comment's author was already checked by
   * its author_association; a Slack user's linked login was not.
   */
  source: "comment" | "slack";
  /** Names one comment or slash-command invocation, so a redelivery dispatches once. */
  ref: string;
}

const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export const canRunCiCommands = (author: GithubActor, authorAssociation: string): boolean =>
  !author.isBot && TRUSTED_ASSOCIATIONS.has(authorAssociation);

/** Runs the `/keanu` command a new PR conversation comment starts with. */
export async function onCommentCommand(
  deps: PrDeps,
  ev: IssueCommentEvent,
  signal?: AbortSignal,
): Promise<void> {
  const { command, comment } = ev;
  if (!command || ev.action !== "created") return;
  if (!canRunCiCommands(comment.author, comment.authorAssociation)) {
    deps.logger.info("skipped CI command", {
      repo: ev.repo,
      number: ev.number,
      commentId: comment.id,
      reason: "commenter may not run CI commands",
    });
    return;
  }
  await runCiCommand(
    deps,
    {
      repo: ev.repo,
      number: ev.number,
      command,
      requestedBy: comment.author.login,
      source: "comment",
      ref: `github:${comment.id}`,
    },
    signal,
  );
}

/**
 * Dispatches the command to CI and acknowledges it in the PR channel. The
 * acknowledgement is the record that the request ran: the dispatch fires after
 * the claim and before the post, so a redelivery finds the posted message and
 * stops. If the post fails after the dispatch, the retry dispatches again,
 * because a lost request is worse than a rare duplicate.
 */
export async function runCiCommand(
  deps: PrDeps,
  request: CiCommandRequest,
  signal?: AbortSignal,
): Promise<void> {
  const { db, logger, ciCommands } = deps;
  const fields = { repo: request.repo, number: request.number, ref: request.ref };
  if (!ciCommands?.repos.has(request.repo.toLowerCase())) {
    logger.info("skipped CI command", { ...fields, reason: "repo not enabled" });
    return;
  }
  const pr = await findByRepoNumber(db, request.repo, request.number);
  if (!pr) throw new Retry(`PR channel is not ready for ${request.repo}#${request.number}`);

  await session(
    deps,
    { kind: "existing", githubPrId: pr.githubPrId },
    async (s) => {
      const { id } = await s.channelPr();
      const delivered = await s.deliver(keys.ciCommand(id, request.ref), async () => {
        const { outcome, dispatch } = await decide(ciCommands, request);
        logger.info("answering CI command", { ...fields, outcome: outcome.kind });
        return {
          message: { kind: "ci_command", requester: request.requestedBy, outcome },
          beforePost: dispatch,
        };
      });
      if (delivered.status === "already-sent") {
        logger.info("skipped CI command", { ...fields, reason: "already answered" });
      }
    },
    signal,
  );
}

async function decide(
  ciCommands: CiCommands,
  request: CiCommandRequest,
): Promise<{ outcome: CiCommandOutcome; dispatch?: () => Promise<void> }> {
  if (request.command.kind === "help") {
    return { outcome: { kind: "help", commands: ciCommandHelp() } };
  }
  const spec = CI_COMMANDS[request.command.name];
  const usage = `${KEANU_SLASH_COMMAND} ${request.command.name}`;
  if (
    request.source === "slack" &&
    !(await ciCommands.fetchWriteAccess(request.repo, request.requestedBy))
  ) {
    const reason = `${request.requestedBy} doesn't have write access to ${request.repo}`;
    return { outcome: { kind: "refused", usage, reason } };
  }
  const { snapshot } = await ciCommands.fetchSnapshot(request.repo, request.number);
  const reason = refusal(request.repo, snapshot);
  if (reason) return { outcome: { kind: "refused", usage, reason } };
  return {
    outcome: { kind: "sent", request: spec.request },
    dispatch: () =>
      ciCommands.dispatch({
        repo: request.repo,
        eventType: spec.eventType,
        pr: request.number,
        requestedBy: request.requestedBy,
      }),
  };
}

function refusal(repo: string, snapshot: PullRequestSnapshot | undefined): string | undefined {
  if (!snapshot) return "GitHub can't find this PR";
  if (snapshot.state !== "open") return "this PR is closed";
  if (snapshot.headRepo?.toLowerCase() !== repo.toLowerCase()) {
    return "this PR comes from a fork, and CI does not run fork PRs";
  }
  return undefined;
}
