import { createHmac } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "#lib";
import type { Db } from "../db/client.ts";
import { jobs } from "../db/schema.ts";
import { useTestDb } from "../db/testDb.ts";
import { createGithubWebhookRoute } from "./webhook.ts";

const SECRET = "whsec_test";
const ALLOWED = ["42"];
const sign = (body: string): string =>
  `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;

let db: Db;
let app: ReturnType<typeof createGithubWebhookRoute>;
let nudge: ReturnType<typeof vi.fn<() => void>>;

useTestDb((database) => {
  db = database;
});
beforeEach(async () => {
  nudge = vi.fn<() => void>();
  app = createGithubWebhookRoute({
    db,
    logger: createLogger("error"),
    webhookSecret: SECRET,
    allowedInstallationIds: ALLOWED,
    nudge,
  });
});

const post = (body: string, headers: Record<string, string>) =>
  app.request("/webhooks/github", { method: "POST", body, headers });

const jobCount = async (): Promise<number> => (await db.select().from(jobs)).length;

const body = (overrides: object = {}) =>
  JSON.stringify({ action: "opened", installation: { id: 42 }, number: 1, ...overrides });

describe("github webhook route", () => {
  it("rejects payloads larger than 1 MiB before signature verification or persistence", async () => {
    const oversized = "x".repeat(1024 * 1024 + 1);
    const res = await post(oversized, {
      "x-hub-signature-256": sign(oversized),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-oversized",
      "content-type": "application/json",
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
    expect(await jobCount()).toBe(0);
  });

  it("accepts a valid, allowlisted delivery and enqueues exactly one job", async () => {
    const b = body();
    const res = await post(b, {
      "x-hub-signature-256": sign(b),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-1",
    });
    expect(res.status).toBe(202);
    expect(await jobCount()).toBe(1);
    expect(nudge).toHaveBeenCalledOnce();
  });

  it("rejects a tampered body with 401 and writes no job", async () => {
    const b = body();
    const res = await post(`${b} `, {
      "x-hub-signature-256": sign(b),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-2",
    });
    expect(res.status).toBe(401);
    expect(await jobCount()).toBe(0);
    expect(nudge).not.toHaveBeenCalled();
  });

  it("rejects a valid signature from a non-allowlisted installation (403, no job)", async () => {
    const b = body({ installation: { id: 999 } });
    const res = await post(b, {
      "x-hub-signature-256": sign(b),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-3",
    });
    expect(res.status).toBe(403);
    expect(await jobCount()).toBe(0);
  });

  it("ACKs a delivery no handler acts on without writing a job", async () => {
    const cases: [event: string, body: string][] = [
      ["check_run", body({ action: "created", check_run: { status: "queued", head_sha: "abc" } })],
      ["issue_comment", body({ action: "created", issue: { number: 3 } })],
      ["ping", body({ zen: "hi" })],
    ];
    for (const [event, b] of cases) {
      const res = await post(b, {
        "x-hub-signature-256": sign(b),
        "x-github-event": event,
        "x-github-delivery": `d-ignored-${event}`,
      });
      expect(res.status, event).toBe(200);
      expect(await res.json(), event).toMatchObject({ ok: true, ignored: expect.any(String) });
    }
    expect(await jobCount()).toBe(0);
    expect(nudge).not.toHaveBeenCalled();
  });

  it("still enqueues a completed check run and a malformed handled payload", async () => {
    const cases: [event: string, body: string][] = [
      ["check_run", body({ action: "completed", check_run: { status: "completed" } })],
      ["pull_request_review", body({ action: "submitted" })],
    ];
    for (const [event, b] of cases) {
      const res = await post(b, {
        "x-hub-signature-256": sign(b),
        "x-github-event": event,
        "x-github-delivery": `d-handled-${event}`,
      });
      expect(res.status, event).toBe(202);
    }
    expect(await jobCount()).toBe(2);
  });

  it("ACKs a duplicate delivery without creating a second job", async () => {
    const b = body();
    const headers = {
      "x-hub-signature-256": sign(b),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-4",
    };
    await post(b, headers);
    const res = await post(b, headers);
    expect(res.status).toBe(200);
    expect(await jobCount()).toBe(1);
    expect(nudge).toHaveBeenCalledOnce();
  });

  describe("when the database connection is lost", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const deliver = (id: string) => {
      const b = body();
      return post(b, {
        "x-hub-signature-256": sign(b),
        "x-github-event": "pull_request",
        "x-github-delivery": id,
      });
    };
    /** Intercepts the job insert only; PGlite also calls `query` for its own setup. */
    const onSave = (save: (run: () => Promise<unknown>) => Promise<unknown>) => {
      const { $client: client } = db as unknown as { $client: PGlite };
      const query = client.query.bind(client);
      vi.spyOn(client, "query").mockImplementation(async (...args) => {
        const run = () => query(...args);
        return (await (args[0].includes('insert into "jobs"') ? save(run) : run())) as never;
      });
    };
    afterEach(() => vi.restoreAllMocks());

    it("holds the delivery and saves it once the database is back", async () => {
      let failures = 2;
      onSave(async (run) => {
        if (failures-- > 0) throw refused;
        return run();
      });
      expect((await deliver("d-outage")).status).toBe(202);
      expect(await jobCount()).toBe(1);
      expect(nudge).toHaveBeenCalledOnce();
    });

    it("keeps one job when the save landed but its reply was lost", async () => {
      let lost = false;
      onSave(async (run) => {
        const result = await run();
        if (lost) return result;
        lost = true;
        throw refused;
      });
      expect((await deliver("d-lost-reply")).status).toBe(200);
      expect(await jobCount()).toBe(1);
    });

    it("fails at once past the limit on waiting deliveries", async () => {
      let down = true;
      let tries = 0;
      onSave(async (run) => {
        tries++;
        if (down) throw refused;
        return run();
      });
      const waiting = Array.from({ length: 200 }, (_, i) => deliver(`d-wait-${i}`));
      await vi.waitFor(() => expect(tries).toBeGreaterThanOrEqual(200));
      const started = performance.now();
      expect((await deliver("d-over")).status).toBe(500);
      expect(performance.now() - started).toBeLessThan(2_000);
      down = false;
      const statuses = await Promise.all(waiting.map(async (res) => (await res).status));
      expect(new Set(statuses)).toEqual(new Set([202]));
    });
  });
});
