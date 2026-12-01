import { describe, expect, it, vi } from "vitest";
import type { InstallationAuth } from "./auth.ts";
import { createRepositoryDispatcher } from "./dispatches.ts";
import { GithubApiError } from "./http.ts";

const auth: InstallationAuth = {
  getToken: vi.fn(async () => "token"),
  invalidate: vi.fn(),
};

describe("createRepositoryDispatcher", () => {
  it("sends the event type with only the PR number and requester as the client payload", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const dispatch = createRepositoryDispatcher(auth, "42", { fetch: fetchFn });

    await dispatch({
      repo: "unkeyed/unkey",
      eventType: "keanu.deploy-preview",
      pr: 8972,
      requestedBy: "octocat",
    });

    expect(fetchFn).toHaveBeenCalledOnce();
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("https://api.github.com/repos/unkeyed/unkey/dispatches");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      event_type: "keanu.deploy-preview",
      client_payload: { pr: 8972, requested_by: "octocat" },
    });
  });

  it("fails when the App lacks Contents write", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("{}", { status: 403 }));
    const dispatch = createRepositoryDispatcher(auth, "42", { fetch: fetchFn });

    await expect(
      dispatch({ repo: "unkeyed/unkey", eventType: "keanu.bump-sdk", pr: 1, requestedBy: "oz" }),
    ).rejects.toMatchObject({ name: GithubApiError.name, status: 403 });
  });
});
