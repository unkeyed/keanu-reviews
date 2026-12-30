import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Db } from "./client.ts";
import * as schema from "./schema.ts";

const migrationDir = fileURLToPath(new URL("./migrations", import.meta.url));

export function migrationFiles() {
  return readdirSync(migrationDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

export function migrationStatements(file: string) {
  return readFileSync(`${migrationDir}/${file}`, "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function createTestDb(): Promise<{ db: Db; client: PGlite }> {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;

  for (const file of migrationFiles()) {
    for (const statement of migrationStatements(file)) await client.exec(statement);
  }

  return { db, client };
}
