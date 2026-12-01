import type { InstallationAuth } from "./auth.ts";
import { type GithubRequestOptions, encodedRepoPath, githubPostJson } from "./http.ts";

export interface RepositoryDispatch {
  repo: string;
  eventType: string;
  pr: number;
  /** GitHub login of the person who asked for the run. */
  requestedBy: string;
}

export type RepositoryDispatcher = (dispatch: RepositoryDispatch) => Promise<void>;

/**
 * Fires a `repository_dispatch` event that CI workflows listen for. GitHub
 * requires the App to have repository Contents: write for this call.
 */
export function createRepositoryDispatcher(
  auth: InstallationAuth,
  installationId: string,
  options: GithubRequestOptions = {},
): RepositoryDispatcher {
  return async ({ repo, eventType, pr, requestedBy }) => {
    await githubPostJson(
      auth,
      installationId,
      `/repos/${encodedRepoPath(repo)}/dispatches`,
      { event_type: eventType, client_payload: { pr, requested_by: requestedBy } },
      options,
    );
  };
}
