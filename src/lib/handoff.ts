import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a request can still do after this process is gone, if it was sent and
 * never answered: nothing that matters, post something, or undo newer state.
 */
export type LateEffect = "harmless" | "post" | "state";

/** Returns false when an unanswered request makes the lease unsafe to give up. */
export type HandBack = (unanswered: ReadonlySet<LateEffect>) => Promise<boolean>;

interface Run {
  stopping: () => boolean;
  waiting: number;
  finishing: number;
  frozen: boolean;
  requests: Set<{ late: LateEffect }>;
  handBacks: Set<HandBack>;
}

const current = new AsyncLocalStorage<Run>();
const NEVER = new Promise<never>(() => {});
const POLL_MS = 10;

const startsNothing = (run: Run) => run.frozen || (run.stopping() && run.finishing === 0);

/**
 * Wraps everything a handler awaits outside the database. While stopping, the
 * handler freezes here for good instead of seeing an error, because an error
 * could be caught and the work after it recorded as done.
 */
export async function outside<T>(work: () => Promise<T>): Promise<T> {
  const run = current.getStore();
  if (!run) return work();
  run.waiting += 1;
  try {
    return await (startsNothing(run) ? NEVER : work());
  } finally {
    if (run.frozen) await NEVER;
    run.waiting -= 1;
    if (run.waiting === 0) run.requests.clear();
  }
}

/** Wraps one external request, inside `outside`. None starts once the process hands its work back. */
export async function request<T>(late: LateEffect, send: () => Promise<T>): Promise<T> {
  const run = current.getStore();
  if (!run) return send();
  if (startsNothing(run)) return NEVER;
  const sent = { late };
  run.requests.add(sent);
  try {
    const answer = await send();
    // A post that landed counts as unanswered until the handler has its result.
    if (late !== "post") run.requests.delete(sent);
    return answer;
  } catch (error) {
    run.requests.delete(sent);
    throw error;
  }
}

/** Follow-up calls that a rerun would skip, so they may still start while stopping. */
export async function finishing<T>(work: () => Promise<T>): Promise<T> {
  const run = current.getStore();
  if (!run) return work();
  run.finishing += 1;
  try {
    return await work();
  } finally {
    run.finishing -= 1;
  }
}

/** Registers how to give up a lease the current handler holds. Call the result once it is released. */
export function onHandBack(handBack: HandBack): () => void {
  const run = current.getStore();
  run?.handBacks.add(handBack);
  return () => run?.handBacks.delete(handBack);
}

export interface Handoff {
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Freezes every run and gives up its leases. Resolves by `giveUpMs`, whatever the database does. */
  handBack(limits: { answerMs: number; giveUpMs: number }): Promise<{
    handedBack: number;
    kept: number;
  }>;
}

export function createHandoff(): Handoff {
  const runs = new Set<Run>();
  let stopping = false;
  return {
    async run(work) {
      const run: Run = {
        stopping: () => stopping,
        waiting: 0,
        finishing: 0,
        frozen: false,
        requests: new Set(),
        handBacks: new Set(),
      };
      runs.add(run);
      try {
        return await current.run(run, work);
      } finally {
        runs.delete(run);
      }
    },
    async handBack({ answerMs, giveUpMs }) {
      stopping = true;
      const startedAt = performance.now();
      const elapsed = () => performance.now() - startedAt;
      const releases: Promise<void>[] = [];
      let handedBack = 0;
      const active = () => [...runs].filter((run) => !run.frozen);
      const total = runs.size;
      while (active().length > 0 && elapsed() < giveUpMs) {
        for (const run of active()) {
          // Not waiting means it is using the database, so it can still write.
          if (run.waiting === 0) continue;
          const settled = run.requests.size === 0 && run.finishing === 0;
          if (!settled && elapsed() < answerMs) continue;
          run.frozen = true;
          releases.push(
            giveUpLeases(run).then((complete) => {
              if (complete) handedBack += 1;
            }),
          );
        }
        await sleep(POLL_MS);
      }
      const finished = total - releases.length - active().length;
      await Promise.race([Promise.all(releases), sleep(Math.max(0, giveUpMs - elapsed()))]);
      return { handedBack, kept: total - finished - handedBack };
    },
  };
}

/** Innermost lease first, so the job is offered to the next process only once its PR is free. */
async function giveUpLeases(run: Run): Promise<boolean> {
  const unanswered = new Set([...run.requests].map((sent) => sent.late));
  let complete = true;
  try {
    for (const handBack of [...run.handBacks].reverse()) {
      if (!(await handBack(unanswered))) complete = false;
    }
  } catch {
    return false;
  }
  return complete;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
