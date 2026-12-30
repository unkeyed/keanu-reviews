import { describe, expect, it, vi } from "vitest";
import {
  type LateEffect,
  createHandoff,
  finishing,
  onHandBack,
  outside,
  request,
} from "./handoff.ts";

const LIMITS = { answerMs: 60, giveUpMs: 200 };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const call = <T>(late: LateEffect, send: () => Promise<T>) => outside(() => request(late, send));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("handoff", () => {
  it("changes nothing for work outside a run or before shutdown", async () => {
    await expect(call("post", async () => "ts")).resolves.toBe("ts");
    onHandBack(async () => true)();
    const handoff = createHandoff();
    await expect(handoff.run(() => call("post", async () => "ts"))).resolves.toBe("ts");
    expect(await handoff.handBack(LIMITS)).toEqual({ handedBack: 0, kept: 0 });
  });

  it("lets an answer be recorded, then freezes the handler before its next call", async () => {
    const handoff = createHandoff();
    const answer = deferred<string>();
    const steps: string[] = [];
    const second = vi.fn(async () => undefined);
    void handoff.run(async () => {
      onHandBack(async (unanswered) => {
        steps.push(`released ${unanswered.size}`);
        return true;
      });
      try {
        steps.push(await call("post", () => answer.promise));
        await call("harmless", second);
      } catch {
        steps.push("saw an error");
      }
      steps.push("carried on");
    });
    const result = handoff.handBack({ answerMs: 150, giveUpMs: 300 });
    await settle();
    expect(steps).toEqual([]);
    answer.resolve("recorded");

    expect(await result).toEqual({ handedBack: 1, kept: 0 });
    await settle();
    expect(steps).toEqual(["recorded", "released 0"]);
    expect(second).not.toHaveBeenCalled();
  });

  it("names the unanswered request and drops its answer after the lease is given up", async () => {
    const handoff = createHandoff();
    const answer = deferred();
    const seen: LateEffect[][] = [];
    const write = vi.fn();
    void handoff.run(async () => {
      onHandBack(async (unanswered) => {
        seen.push([...unanswered]);
        return !unanswered.has("post");
      });
      await call("post", () => answer.promise);
      write();
    });

    expect(await handoff.handBack(LIMITS)).toEqual({ handedBack: 0, kept: 1 });
    answer.resolve();
    await settle();
    expect(seen).toEqual([["post"]]);
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps the leases of a handler that is still using the database", async () => {
    const handoff = createHandoff();
    const release = vi.fn(async () => true);
    void handoff.run(async () => {
      onHandBack(release);
      await new Promise(() => {});
    });

    expect(await handoff.handBack(LIMITS)).toEqual({ handedBack: 0, kept: 1 });
    expect(release).not.toHaveBeenCalled();
  });

  it("gives up on time when a release never returns", async () => {
    const handoff = createHandoff();
    void handoff.run(async () => {
      onHandBack(() => new Promise(() => {}));
      await call("harmless", () => new Promise(() => {}));
    });
    const startedAt = performance.now();

    expect(await handoff.handBack(LIMITS)).toEqual({ handedBack: 0, kept: 1 });
    expect(performance.now() - startedAt).toBeLessThan(LIMITS.giveUpMs + 100);
  });

  it("releases the innermost lease first and stops at one that fails", async () => {
    const order: string[] = [];
    const lease = (name: string, fails = false) =>
      onHandBack(async () => {
        order.push(name);
        if (fails) throw new Error("database gone");
        return true;
      });
    const handoff = createHandoff();
    void handoff.run(async () => {
      lease("job");
      lease("pr", true);
      lease("message");
      lease("done")();
      await call("harmless", () => new Promise(() => {}));
    });

    expect(await handoff.handBack(LIMITS)).toEqual({ handedBack: 0, kept: 1 });
    expect(order).toEqual(["message", "pr"]);
  });

  it("still starts follow-up calls that a rerun would skip", async () => {
    const handoff = createHandoff();
    const create = deferred();
    const topic = vi.fn(async () => undefined);
    const next = vi.fn(async () => undefined);
    void handoff.run(async () => {
      await call("harmless", () => create.promise);
      await finishing(() => call("harmless", topic));
      await call("harmless", next);
    });
    const result = handoff.handBack({ answerMs: 150, giveUpMs: 300 });
    await settle();
    create.resolve();

    expect(await result).toEqual({ handedBack: 1, kept: 0 });
    expect(topic).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });
});
