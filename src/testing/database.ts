import { beforeEach } from "vitest";
import type { Db } from "../db/client.ts";
import { createTestDb } from "../db/testDb.ts";

export function beforeEachDb(setup: (db: Db) => void | Promise<void>) {
  beforeEach(async ({ onTestFinished }) => {
    const { db, client } = await createTestDb();
    onTestFinished(() => client.close());
    await setup(db);
  });
}
