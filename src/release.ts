/**
 * Where RAGStation's releases live, for GET /v1/admin/server-info (`release`). The admin panel's browser asks
 * `latestReleaseApi` itself when `checkForUpdates` is on; the server never contacts GitHub.
 */
const REPOSITORY_URL = "https://github.com/kmkarakaya/ragstation";
const LATEST_RELEASE_API = "https://api.github.com/repos/kmkarakaya/ragstation/releases/latest";

export type ReleaseInfo = {
  notesUrl: string;
  releasesUrl: string;
  latestReleaseApi: string;
  composeUrl: string;
  checkForUpdates: boolean;
};

export function describeRelease(version: string, checkForUpdates: boolean): ReleaseInfo {
  return {
    notesUrl: `${REPOSITORY_URL}/releases/tag/v${version}`,
    releasesUrl: `${REPOSITORY_URL}/releases`,
    latestReleaseApi: LATEST_RELEASE_API,
    composeUrl: `${REPOSITORY_URL}/releases/latest/download/docker-compose.yml`,
    checkForUpdates,
  };
}
