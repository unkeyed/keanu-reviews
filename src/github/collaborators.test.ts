import { describe, expect, it, vi } from "vitest";
import type { InstallationAuth } from "./auth.ts";
import { createWriteAccessFetcher } from "./collaborators.ts";
import { GithubApiError } from "./http.ts";

const auth: InstallationAuth = {
  getToken: vi.fn(async () => "token"),
  invalidate: vi.fn(),
};

const respond = (status: number, body?: unknown) =>
  vi.fn<typeof fetch>(
    async () => new Response(body === undefined ? null : JSON.stringify(body), { status }),
  );

describe("createWriteAccessFetcher", () => {
  it("asks GitHub for the user's permission on the repository", async () => {
    const fetchFn = respond(200, { permission: "write", role_name: "write" });
    await createWriteAccessFetcher(auth, "42", { fetch: fetchFn })("unkeyed/unkey", "octocat");

    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/unkeyed/unkey/collaborators/octocat/permission",
    );
  });

  it.each([
    ["admin", "admin", true],
    ["maintain", "write", true],
    ["write", "write", true],
    ["a custom role based on write", "write", true],
    ["triage", "read", false],
    ["read", "read", false],
    ["no role", "none", false],
  ])("reports %s (permission %s) as write access: %s", async (_, permission, expected) => {
    const hasWrite = createWriteAccessFetcher(auth, "42", {
      fetch: respond(200, { permission, role_name: "irrelevant" }),
    });
    expect(await hasWrite("unkeyed/unkey", "octocat")).toBe(expected);
  });

  it("answers no for a user who is not a collaborator", async () => {
    const hasWrite = createWriteAccessFetcher(auth, "42", { fetch: respond(404, {}) });
    expect(await hasWrite("unkeyed/unkey", "stranger")).toBe(false);
  });

  it("fails on a server error, so the caller can retry", async () => {
    const hasWrite = createWriteAccessFetcher(auth, "42", { fetch: respond(502, {}) });
    await expect(hasWrite("unkeyed/unkey", "octocat")).rejects.toMatchObject({
      name: GithubApiError.name,
      status: 502,
    });
  });
});
