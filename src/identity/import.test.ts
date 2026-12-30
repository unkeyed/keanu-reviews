import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runIdentityImportCli } from "../admin/importIdentities.ts";
import type { Db } from "../db/client.ts";
import { useTestDb } from "../db/testDb.ts";
import { testContext } from "../testing/context.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { importIdentities } from "./link.ts";
import { findByGithubId } from "./store.ts";

let db: Db;
let slack: FakeSlackGateway;

const users: Record<string, { id: number; login: string }> = {
  octocat: { id: 1, login: "octocat" },
  flo: { id: 2, login: "flo" },
};
const fetchGithubUser = vi.fn(async (login: string) => users[login]);

useTestDb((database) => {
  db = database;
});
beforeEach(async () => {
  slack = new FakeSlackGateway();
  slack.emailToUser.set("flo@unkey.com", "U2");
});

describe("importIdentities (U9 admin bulk-import)", () => {
  it("imports valid rows and skips malformed / unknown ones", async () => {
    const result = await importIdentities({ db, slack, fetchGithubUser }, [
      { github_login: "octocat", slack_user_id: "U1" },
      { github_login: "flo", slack_email: "flo@unkey.com" },
      { github_login: "ghost", slack_user_id: "U9" },
      { slack_user_id: "U5" },
    ]);
    expect(result.imported).toBe(2);
    expect(result.skipped).toHaveLength(2);
    expect((await findByGithubId(db, 1))?.slackUserId).toBe("U1");
    expect((await findByGithubId(db, 2))?.slackUserId).toBe("U2");
  });
});

describe("identity import CLI", () => {
  it("reports aggregate results and closes the service context", async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    const dir = await mkdtemp(join(tmpdir(), "identity-import-"));
    try {
      const file = join(dir, "identities.json");
      await writeFile(
        file,
        JSON.stringify([
          { github_login: "octocat", slack_user_id: "U123" },
          { github_login: "ghost", slack_user_id: "U999" },
        ]),
      );
      const ctx = testContext(db, new FakeSlackGateway(), {
        fetchGithubUser: async (login) => (login === "octocat" ? { id: 1, login } : undefined),
      });

      await expect(runIdentityImportCli(["--", file], { stdout, stderr }, () => ctx)).resolves.toBe(
        0,
      );

      expect(JSON.parse(stdout.mock.calls[0]?.[0] as string)).toEqual({
        imported: 1,
        skipped: 1,
        skippedByReason: { "unknown github login": 1 },
      });
      expect(stderr).not.toHaveBeenCalled();
      expect(ctx.closed()).toBe(true);
      expect((await findByGithubId(db, 1))?.slackUserId).toBe("U123");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
