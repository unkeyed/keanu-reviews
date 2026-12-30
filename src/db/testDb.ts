import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach } from "vitest";
import type { Db } from "./client.ts";
import * as schema from "./schema.ts";

/**
 * In-memory Postgres (PGlite) for offline repository tests. Applies the generated
 * init migration so tests exercise the real schema, not a hand-rolled copy.
 *
 * The live PlanetScale-migration gate in the Verification Contract still requires
 * a real DATABASE_URL — this harness covers repository behavior offline only.
 */
const migrationDir = fileURLToPath(new URL("./migrations", import.meta.url));

export async function createTestDb(): Promise<{ db: Db; client: PGlite }> {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;

  for (const file of readdirSync(migrationDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const ddl = readFileSync(`${migrationDir}/${file}`, "utf8");
    // drizzle emits statements separated by a breakpoint marker.
    for (const stmt of ddl.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) await client.exec(trimmed);
    }
  }

  return { db, client };
}

/**
 * Share one migrated database within a sequential suite of data-only tests.
 * Register before other setup hooks so they always see empty tables. Tests
 * changing DDL or session state must use createTestDb instead.
 */
export function useTestDb(setDb: (db: Db, client: PGlite) => void): void {
  let fixture: Awaited<ReturnType<typeof createTestDb>>;
  let reset: string;

  beforeAll(async () => {
    fixture = await createTestDb();
    const { rows } = await fixture.client.query<{ tables: string }>(
      "select string_agg(quote_ident(tablename), ', ') as tables from pg_tables where schemaname = 'public'",
    );
    if (!rows[0]?.tables) throw new Error("No migrated tables to reset");
    reset = `truncate table ${rows[0].tables} restart identity`;
    setDb(fixture.db, fixture.client);
  });

  beforeEach(async () => {
    await fixture.client.exec(reset);
  });

  afterAll(async () => {
    await fixture?.client.close();
  });
}
