import type { InstallationAuth } from "./auth.ts";
import {
  GithubApiError,
  type GithubRequestOptions,
  encodedRepoPath,
  githubGetJson,
} from "./http.ts";

/** Whether a GitHub user can push to a repository. */
export type WriteAccessFetcher = (repoFullName: string, login: string) => Promise<boolean>;

const PUSH_PERMISSIONS: ReadonlySet<string> = new Set(["admin", "write"]);

/**
 * Reads the user's repository permission, which needs only Metadata: read.
 * The legacy `permission` field reports maintain as `write` and a custom role
 * as its base role, so it answers "can push" for every role; `role_name` would
 * name a custom role without saying what it allows. A 404 means the user is
 * not a collaborator.
 */
export function createWriteAccessFetcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): WriteAccessFetcher {
  return async (repoFullName, login) => {
    const path = `/repos/${encodedRepoPath(repoFullName)}/collaborators/${encodeURIComponent(login)}/permission`;
    const body = await githubGetJson<{ permission?: unknown }>(auth, installationId, path, options);
    if (body === undefined) return false;
    if (typeof body.permission !== "string") {
      throw new GithubApiError("GitHub API returned an unexpected response shape", {
        kind: "invalid_response",
        url: `https://api.github.com${path}`,
      });
    }
    return PUSH_PERMISSIONS.has(body.permission);
  };
}
