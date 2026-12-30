import { describe, expect, it } from "vitest";
import type { Db } from "#db";
import { createGithubEmailFetcher } from "../github/users.ts";
import { beforeEachDb } from "../testing/database.ts";
import { FakeSlackGateway } from "../testing/fakeSlack.ts";
import { resolveSlackUser } from "./resolve.ts";
import { findSlackUsersByGithubLogins, upsertIdentity } from "./store.ts";

let db: Db;

beforeEachDb((freshDb) => {
  db = freshDb;
});

describe("findSlackUsersByGithubLogins", () => {
  it("resolves a linked login case-insensitively", async () => {
    await upsertIdentity(db, {
      githubUserId: 7,
      githubLogin: "Dave-Hawkins",
      slackUserId: "Udave",
      source: "self-link",
    });
    expect(await findSlackUsersByGithubLogins(db, ["dave-hawkins"])).toEqual(
      new Map([["dave-hawkins", "Udave"]]),
    );
    expect(await findSlackUsersByGithubLogins(db, ["DAVE-HAWKINS"])).toEqual(
      new Map([["dave-hawkins", "Udave"]]),
    );
  });

  it("leaves an unlinked login out", async () => {
    expect(await findSlackUsersByGithubLogins(db, ["nobody"])).toEqual(new Map());
  });

  it("resolves several logins at once, preferring the most recently linked row", async () => {
    await upsertIdentity(db, {
      githubUserId: 1,
      githubLogin: "reused",
      slackUserId: "Uold",
      source: "self-link",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await upsertIdentity(db, {
      githubUserId: 2,
      githubLogin: "Reused",
      slackUserId: "Unew",
      source: "self-link",
    });
    await upsertIdentity(db, {
      githubUserId: 3,
      githubLogin: "bob",
      slackUserId: "Ubob",
      source: "self-link",
    });
    expect(await findSlackUsersByGithubLogins(db, ["reused", "bob", "nobody"])).toEqual(
      new Map([
        ["reused", "Unew"],
        ["bob", "Ubob"],
      ]),
    );
  });
});

describe("resolveSlackUser", () => {
  it("resolves a user linked after a cached miss at once", async () => {
    const auth = { getToken: async () => "token", invalidate: () => {} };
    const fetchGithubEmail = createGithubEmailFetcher(auth, "42", {
      fetch: async () => Response.json({ email: null }),
    });
    const deps = { db, slack: new FakeSlackGateway(), fetchGithubEmail };
    const oz = { githubId: 100, login: "oz" };

    expect(await resolveSlackUser(deps, oz)).toBeUndefined();
    await upsertIdentity(db, {
      githubUserId: 100,
      githubLogin: "oz",
      slackUserId: "U100",
      source: "self-link",
    });

    expect(await resolveSlackUser(deps, oz)).toBe("U100");
  });
});
