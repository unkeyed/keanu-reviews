import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobPrKeys } from "#events";
import type { PrId } from "#lib";
import type { LedgerKind } from "../slack/catalog.ts";
import { claim } from "../slack/ledger.ts";
import type { Db } from "./client.ts";
import * as schema from "./schema.ts";

const migrationDirectory = fileURLToPath(new URL("./migrations", import.meta.url));
let client: PGlite;

async function applyMigration(client: PGlite, fileName: string): Promise<void> {
  const ddl = readFileSync(`${migrationDirectory}/${fileName}`, "utf8");
  for (const statement of ddl.split("--> statement-breakpoint")) {
    const sql = statement.trim();
    if (sql) await client.exec(sql);
  }
}

function legacyClientMessageId(naturalKey: string): string {
  const hash = createHash("md5").update(naturalKey).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20),
  ].join("-");
}

beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
});
afterAll(() => client?.close());

beforeEach(async () => {
  // Start each upgrade with an empty schema, preserving migration commit boundaries.
  await client.exec("drop schema public cascade; create schema public");
});

describe("incremental legacy-schema upgrade", () => {
  it("consolidates already-attempted messages and repository-rename PR history", async () => {
    await applyMigration(client, "0000_init.sql");

    await client.exec(`
      INSERT INTO "pull_requests" (
        "id", "repo_full_name", "number", "github_pr_id", "channel_id",
        "current_state", "head_sha", "root_message_ts", "created_at", "updated_at"
      ) VALUES
        (
          'legacy-canonical', 'old-owner/repo', 7, 9001, 'C-ESTABLISHED',
          'pr', 'old-sha', '100.001', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
        ),
        (
          'legacy-fresh', 'new-owner/repo', 7, 9001, NULL,
          'merged', 'new-sha', NULL, '2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z'
        );

      INSERT INTO "messages" (
        "id", "pr_id", "github_event_ref", "slack_ts", "kind", "created_at"
      ) VALUES
        ('null-placeholder', 'legacy-canonical', NULL, '-', 'lifecycle', '2026-01-01T00:00:00Z'),
        ('null-real', 'legacy-canonical', NULL, '101.001', 'lifecycle', '2026-01-01T00:01:00Z'),
        ('placeholder-only', 'legacy-fresh', 'check-1', '-', 'ci', '2026-01-01T00:02:00Z'),
        ('review-real', 'legacy-canonical', 'review-1', '102.001', 'review', '2026-01-01T00:03:00Z'),
        ('review-placeholder', 'legacy-fresh', 'review-1', '-', 'review', '2026-01-01T00:04:00Z'),
        ('fresh-unique', 'legacy-fresh', 'issue-1', '103.001', 'issue', '2026-01-01T00:05:00Z');

      INSERT INTO "reminders" (
        "id", "pr_id", "reviewer_github_id", "due_at", "status", "created_at"
      ) VALUES
        (
          'legacy-canonical::101', 'legacy-canonical', 101,
          '2026-01-01T12:00:00Z', 'sent', '2026-01-01T00:00:00Z'
        ),
        (
          'legacy-fresh::101', 'legacy-fresh', 101,
          '2026-01-02T12:00:00Z', 'pending', '2026-01-02T00:00:00Z'
        ),
        (
          'legacy-fresh::202', 'legacy-fresh', 202,
          '2026-01-03T12:00:00Z', 'pending', '2026-01-03T00:00:00Z'
        );
    `);

    await applyMigration(client, "0001_durable_leases.sql");
    await applyMigration(client, "0002_cooing_nehzno.sql");

    const afterMessageUpgrade = await client.query<{
      id: string;
      natural_key: string;
      client_msg_id: string;
      slack_ts: string | null;
      status: string;
    }>(`
      SELECT "id", "natural_key", "client_msg_id", "slack_ts", "status"::text
      FROM "messages"
      ORDER BY "id"
    `);
    expect(afterMessageUpgrade.rows.map(({ id }) => id)).not.toContain("null-placeholder");
    expect(afterMessageUpgrade.rows.map(({ id }) => id)).toContain("null-real");
    expect(afterMessageUpgrade.rows.every(({ status }) => status === "sent")).toBe(true);
    expect(
      afterMessageUpgrade.rows.find(({ id }) => id === "placeholder-only")?.slack_ts,
    ).toBeNull();
    for (const message of afterMessageUpgrade.rows) {
      expect(message.client_msg_id).toBe(legacyClientMessageId(message.natural_key));
      expect(message.client_msg_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    }

    await applyMigration(client, "0003_naive_bloodaxe.sql");

    const upgradedPr = await client.query<{
      id: string;
      repo_full_name: string;
      current_state: string;
      head_sha: string;
      channel_id: string;
      root_message_ts: string;
      updated_at: Date;
    }>(`
      SELECT
        "id", "repo_full_name", "current_state"::text, "head_sha", "channel_id",
        "root_message_ts", "updated_at"
      FROM "pull_requests"
      WHERE "github_pr_id" = 9001
    `);
    expect(upgradedPr.rows).toHaveLength(1);
    expect(upgradedPr.rows[0]).toMatchObject({
      id: "legacy-canonical",
      repo_full_name: "new-owner/repo",
      current_state: "merged",
      head_sha: "new-sha",
      channel_id: "C-ESTABLISHED",
      root_message_ts: "100.001",
    });
    expect(new Date(upgradedPr.rows[0]?.updated_at as Date).toISOString()).toBe(
      "2026-02-02T00:00:00.000Z",
    );

    const messages = await client.query<{
      id: string;
      pr_id: string;
      natural_key: string;
      client_msg_id: string;
      slack_ts: string | null;
      status: string;
    }>(`
      SELECT "id", "pr_id", "natural_key", "client_msg_id", "slack_ts", "status"::text
      FROM "messages"
      ORDER BY "id"
    `);
    expect(messages.rows).toHaveLength(4);
    expect(messages.rows.every(({ pr_id }) => pr_id === "legacy-canonical")).toBe(true);
    expect(messages.rows.every(({ status }) => status === "sent")).toBe(true);
    expect(new Set(messages.rows.map(({ natural_key }) => natural_key)).size).toBe(
      messages.rows.length,
    );
    for (const message of messages.rows) {
      expect(message.client_msg_id).toBe(legacyClientMessageId(message.natural_key));
    }
    expect(messages.rows.find(({ id }) => id === "review-real")?.slack_ts).toBe("102.001");
    expect(messages.rows.map(({ id }) => id)).not.toContain("review-placeholder");

    const reminders = await client.query<{
      id: string;
      pr_id: string;
      reviewer_github_id: number;
      status: string;
    }>(`
      SELECT "id", "pr_id", "reviewer_github_id", "status"::text
      FROM "reminders"
      ORDER BY "reviewer_github_id"
    `);
    expect(reminders.rows).toEqual([
      {
        id: "legacy-canonical::101",
        pr_id: "legacy-canonical",
        reviewer_github_id: 101,
        status: "pending",
      },
      {
        id: "legacy-canonical::202",
        pr_id: "legacy-canonical",
        reviewer_github_id: 202,
        status: "pending",
      },
    ]);

    await applyMigration(client, "0004_cool_bulldozer.sql");
    const reminderVersions = await client.query<{
      due_at: Date;
      available_at: Date;
      source_updated_at: Date;
      created_at: Date;
      generation: number;
      attempts: number;
    }>(`
      SELECT "due_at", "available_at", "source_updated_at", "created_at", "generation", "attempts"
      FROM "reminders"
      ORDER BY "reviewer_github_id"
    `);
    expect(reminderVersions.rows).toHaveLength(2);
    for (const reminder of reminderVersions.rows) {
      expect(new Date(reminder.available_at).toISOString()).toBe(
        new Date(reminder.due_at).toISOString(),
      );
      expect(new Date(reminder.source_updated_at).toISOString()).toBe(
        new Date(reminder.created_at).toISOString(),
      );
      expect(reminder.generation).toBe(1);
      expect(reminder.attempts).toBe(0);
    }

    await applyMigration(client, "0005_chubby_masked_marvel.sql");
    const oauthTables = await client.query<{ table_name: string }>(`
      SELECT "table_name"
      FROM "information_schema"."tables"
      WHERE "table_schema" = 'public'
        AND "table_name" IN ('oauth_state_nonces', 'github_link_confirmations')
      ORDER BY "table_name"
    `);
    expect(oauthTables.rows.map(({ table_name }) => table_name)).toEqual([
      "github_link_confirmations",
      "oauth_state_nonces",
    ]);

    // Today's ledger writes every messages column, so finish the upgrade first.
    for (const file of readdirSync(migrationDirectory)
      .filter((name) => name.endsWith(".sql") && name > "0006")
      .sort()) {
      await applyMigration(client, file);
    }
    const db = drizzle(client, { schema }) as unknown as Db;
    await expect(
      claim(
        db,
        { prId: "legacy-canonical" as PrId, kind: "ci" as LedgerKind, ref: "check-1" },
        new Date(),
      ),
    ).resolves.toBeUndefined();

    await expect(
      client.exec(`
        INSERT INTO "pull_requests" (
          "id", "repo_full_name", "number", "github_pr_id", "current_state"
        ) VALUES ('duplicate-id', 'another/repo', 99, 9001, 'pr')
      `),
    ).rejects.toThrow(/pr_github_id_unique|duplicate key|unique/i);
  });
});

describe("job lanes upgrade", () => {
  it("backfills the PR lanes of jobs that can still run, as new deliveries get them", async () => {
    for (const file of readdirSync(migrationDirectory)
      .filter((name) => name.endsWith(".sql") && name < "0010")
      .sort()) {
      await applyMigration(client, file);
    }
    const repository = { full_name: "Unkey/API" };
    const pr = (number: unknown) => JSON.stringify({ repository, pull_request: { number } });
    const run = (prs: unknown) => JSON.stringify({ repository, check_run: { pull_requests: prs } });
    const queued: [id: string, status: string, event: string, raw: string][] = [
      ["pr", "pending", "pull_request", pr(7)],
      ["review", "processing", "pull_request_review", pr(8)],
      ["review-comment", "failed", "pull_request_review_comment", pr(9)],
      [
        "issue-comment",
        "pending",
        "issue_comment",
        JSON.stringify({ repository, issue: { number: 10 } }),
      ],
      [
        "check-run",
        "pending",
        "check_run",
        run([
          { number: 9 },
          { number: 7 },
          { number: 9 },
          null,
          5,
          { number: "3" },
          { number: 4.5 },
        ]),
      ],
      ["check-run-none", "pending", "check_run", run([])],
      ["check-run-object", "pending", "check_run", run({ number: 7 })],
      [
        "decimal-number",
        "pending",
        "pull_request",
        '{"repository":{"full_name":"unkey/api"},"pull_request":{"number":7.0}}',
      ],
      ["string-number", "pending", "pull_request", pr("7")],
      ["no-repository", "pending", "pull_request", JSON.stringify({ pull_request: { number: 7 } })],
      ["other-event", "pending", "installation", pr(7)],
      ["not-an-object", "pending", "pull_request", "[1, 2]"],
      ["purged", "pending", "pull_request", "null"],
      ["done", "done", "pull_request", pr(7)],
    ];
    for (const [id, status, event, raw] of queued) {
      await client.query(
        `INSERT INTO "jobs" ("id", "delivery_id", "event", "status", "raw")
         VALUES ($1, $1, $2, $3::job_status, $4::jsonb)`,
        [id, event, status, raw],
      );
    }

    await applyMigration(client, "0010_job_lanes.sql");

    const { rows } = await client.query<{
      id: string;
      event: string;
      raw: unknown;
      lanes: string[];
    }>(`SELECT "id", "event", "raw", "lanes" FROM "jobs"`);
    const lanes = Object.fromEntries(rows.map((r) => [r.id, [...r.lanes].sort()]));
    const enqueued = Object.fromEntries(rows.map((r) => [r.id, jobPrKeys(r.event, r.raw).sort()]));
    expect(lanes).toEqual({ ...enqueued, done: [] });
    expect(lanes).toMatchObject({
      pr: ["unkey/api#7"],
      review: ["unkey/api#8"],
      "review-comment": ["unkey/api#9"],
      "issue-comment": ["unkey/api#10"],
      "check-run": ["unkey/api#7", "unkey/api#9"],
      "decimal-number": ["unkey/api#7"],
      "string-number": [],
    });
  });
});
