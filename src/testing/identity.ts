import type { Db } from "#db";
import { upsertIdentity } from "#identity";

export const linkFlo = (db: Db) =>
  upsertIdentity(db, {
    githubUserId: 7,
    githubLogin: "flo",
    slackUserId: "U7",
    source: "self-link",
  });
