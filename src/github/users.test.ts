import { describe, expect, it, vi } from "vitest";
import type { InstallationAuth } from "./auth.ts";
import { GithubApiError } from "./http.ts";
import {
  createCiReadinessFetcher,
  createGithubEmailFetcher,
  createGithubUserFetcher,
  createPrForShaFetcher,
  createReviewApprovalFetcher,
} from "./users.ts";

const createAuth = (tokens: string[] = ["token-1"]): InstallationAuth => ({
  getToken: vi.fn(async () => tokens.shift() ?? "token-final"),
  invalidate: vi.fn(),
});

const jsonResponse = (status: number, value: unknown): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("GitHub API fetchers", () => {
  it("returns absence only for a 404", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn(async () => jsonResponse(404, { message: "Not Found" }));
    const fetchUser = createGithubUserFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchUser("missing")).resolves.toBeUndefined();
  });

  it.each([429, 500, 503])("throws a classified API error for HTTP %i", async (status) => {
    const auth = createAuth();
    const fetchFn = vi.fn(async () => jsonResponse(status, { message: "unavailable" }));
    const fetchEmail = createGithubEmailFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchEmail("octocat")).rejects.toMatchObject({
      name: "GithubApiError",
      kind: "http",
      status,
    });
  });

  it("reads a login's public email at most once per five minutes, a private one too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fetchFn = vi.fn(async (url: string | URL | Request) =>
        jsonResponse(200, { email: String(url).endsWith("/ghost") ? null : "oz@example.com" }),
      );
      const fetchEmail = createGithubEmailFetcher(createAuth(), "42", { fetch: fetchFn });

      for (let i = 0; i < 3; i++) {
        expect(await fetchEmail("oz")).toBe("oz@example.com");
        expect(await fetchEmail("ghost")).toBeUndefined();
      }
      expect(fetchFn).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await fetchEmail("ghost");
      expect(fetchFn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates the installation token and retries once after a 401", async () => {
    const auth = createAuth(["stale-token", "fresh-token"]);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(401, { message: "Bad credentials" }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 583231, login: "octocat" }));
    const fetchUser = createGithubUserFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchUser("octocat")).resolves.toEqual({ id: 583231, login: "octocat" });
    expect(auth.invalidate).toHaveBeenCalledOnce();
    expect(auth.invalidate).toHaveBeenCalledWith("42");
    expect(auth.getToken).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: "Bearer stale-token",
    });
    expect(fetchFn.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: "Bearer fresh-token",
    });
  });

  it("does not retry a second 401", async () => {
    const auth = createAuth(["stale-token", "still-invalid"]);
    const fetchFn = vi.fn(async () => jsonResponse(401, { message: "Bad credentials" }));
    const fetchUser = createGithubUserFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchUser("octocat")).rejects.toMatchObject({
      name: "GithubApiError",
      kind: "http",
      status: 401,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(auth.invalidate).toHaveBeenCalledOnce();
  });

  it("aborts a stalled request at the configured timeout", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const fetchUser = createGithubUserFetcher(auth, "42", { fetch: fetchFn, timeoutMs: 5 });
    const request = fetchUser("octocat");

    await expect(request).rejects.toBeInstanceOf(GithubApiError);
    await expect(request).rejects.toMatchObject({ kind: "timeout" });
  });

  const pull = (number: number, state = "open", sha = "abc123") => ({
    number,
    state,
    head: { sha },
  });

  it("returns only the open pull requests whose head is the commit", async () => {
    const stacked = Array.from({ length: 27 }, (_, i) => pull(100 + i, "open", `stacked-${i}`));
    const body = [pull(5, "closed", "merged"), pull(6, "closed"), pull(7), ...stacked, pull(9)];
    const fetchFn = vi.fn(async () => jsonResponse(200, body));
    const fetchPrs = createPrForShaFetcher(createAuth(), "42", { fetch: fetchFn });

    await expect(fetchPrs("unkeyed/example", "abc123")).resolves.toEqual([7, 9]);
  });

  it.each([
    ["not a list", {}],
    ["a null entry", [null]],
    ["no number", [{ ...pull(7), number: undefined }]],
    ["no state", [{ ...pull(7), state: undefined }]],
    ["no head", [{ ...pull(7), head: null }]],
    ["no head sha", [{ ...pull(7), head: {} }]],
  ])("rejects a commit's pull requests with %s, and asks again next time", async (_, body) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, body))
      .mockResolvedValueOnce(jsonResponse(200, [pull(7)]));
    const fetchPrs = createPrForShaFetcher(createAuth(), "42", { fetch: fetchFn });

    await expect(fetchPrs("unkeyed/example", "abc123")).rejects.toMatchObject({
      kind: "invalid_response",
    });
    await expect(fetchPrs("unkeyed/example", "abc123")).resolves.toEqual([7]);
  });

  it("shares one request between concurrent lookups of a commit, for a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fetchFn = vi.fn(async () => jsonResponse(200, []));
      const fetchPrs = createPrForShaFetcher(createAuth(), "42", { fetch: fetchFn });

      await Promise.all(Array.from({ length: 50 }, () => fetchPrs("unkeyed/example", "abc123")));
      vi.advanceTimersByTime(59_000);
      await fetchPrs("unkeyed/example", "abc123");
      expect(fetchFn).toHaveBeenCalledTimes(1);

      await fetchPrs("unkeyed/other", "abc123");
      await fetchPrs("unkeyed/example", "def456");
      expect(fetchFn).toHaveBeenCalledTimes(3);

      vi.advanceTimersByTime(1_000);
      await fetchPrs("unkeyed/example", "abc123");
      expect(fetchFn).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", async () => jsonResponse(502, {})],
    [
      "a rate limit",
      async () => new Response("{}", { status: 403, headers: { "retry-after": "30" } }),
    ],
  ])("does not cache %s", async (_, fail) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce(jsonResponse(200, [pull(7)]));
    const fetchPrs = createPrForShaFetcher(createAuth(), "42", { fetch: fetchFn });

    await expect(fetchPrs("unkeyed/example", "abc123")).rejects.toThrow();
    await expect(fetchPrs("unkeyed/example", "abc123")).resolves.toEqual([7]);
  });

  it("encodes the owner and repo as separate path segments", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, []));
    const fetchPrs = createPrForShaFetcher(auth, "42", { fetch: fetchFn });

    await fetchPrs("own er/re#po", "abc123");
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/own%20er/re%23po/commits/abc123/pulls",
    );
  });

  it("counts current approvals: latest decision per reviewer, ignoring comments", async () => {
    const auth = createAuth();
    const reviews = [
      { user: { id: 1 }, state: "COMMENTED" },
      { user: { id: 1 }, state: "APPROVED" },
      { user: { id: 2 }, state: "CHANGES_REQUESTED" },
      { user: { id: 2 }, state: "APPROVED" },
      { user: { id: 3 }, state: "APPROVED" },
      { user: { id: 3 }, state: "COMMENTED" },
      { user: { id: 4 }, state: "APPROVED" },
      { user: { id: 4 }, state: "DISMISSED" },
    ];
    const fetchFn = vi.fn(async () => jsonResponse(200, reviews));
    const fetchApprovals = createReviewApprovalFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchApprovals("unkey/api", 7)).resolves.toBe(3);
  });

  it("stops paging reviews after 10 full pages instead of counting a partial history", async () => {
    const auth = createAuth();
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      user: { id: i },
      state: "APPROVED",
    }));
    const fetchFn = vi.fn(async () => jsonResponse(200, fullPage));
    const fetchApprovals = createReviewApprovalFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchApprovals("unkey/api", 7)).rejects.toMatchObject({
      name: "GithubApiError",
      kind: "invalid_response",
    });
    expect(fetchFn).toHaveBeenCalledTimes(10);
  });

  it("classifies check runs for one commit and ignores anything else", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/check-runs")) {
        return jsonResponse(200, {
          total_count: 1,
          check_runs: [
            {
              name: "test",
              status: "completed",
              conclusion: "success",
              completed_at: "2026-08-11T12:00:00Z",
            },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    const fetchCi = createCiReadinessFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchCi("unkey/api", "abc123")).resolves.toBe("passing");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("names the unfinished runs, but not when the list was cut short", async () => {
    const page = (total: number) =>
      createCiReadinessFetcher(createAuth(), "42", {
        fetch: async () =>
          jsonResponse(200, {
            total_count: total,
            check_runs: [
              { id: 1, name: "test", status: "queued", conclusion: null },
              {
                id: 3,
                name: "test",
                status: "completed",
                conclusion: "success",
                completed_at: "2026-08-11T12:00:00Z",
              },
              { id: 2, name: "lint", status: "in_progress", conclusion: null },
            ],
          }),
      });
    const onUnfinished = vi.fn();
    await expect(page(3)("unkey/api", "abc123", onUnfinished)).resolves.toBe("pending");
    expect(onUnfinished.mock.calls).toEqual([
      [{ latest: [{ id: 2, name: "lint" }], superseded: [{ id: 1, name: "test" }] }],
    ]);

    onUnfinished.mockClear();
    await expect(page(5000)("unkey/api", "abc123", onUnfinished)).resolves.toBe("pending");
    expect(onUnfinished).not.toHaveBeenCalled();
  });

  it("treats a commit with no check runs as absent", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn(async () => jsonResponse(200, { total_count: 0, check_runs: [] }));
    const fetchCi = createCiReadinessFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchCi("unkey/api", "abc123")).resolves.toBe("absent");
  });

  it("returns undefined counting approvals for a missing PR (404)", async () => {
    const auth = createAuth();
    const fetchFn = vi.fn(async () => jsonResponse(404, { message: "Not Found" }));
    const fetchApprovals = createReviewApprovalFetcher(auth, "42", { fetch: fetchFn });

    await expect(fetchApprovals("unkey/api", 7)).resolves.toBeUndefined();
  });
});
