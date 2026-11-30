/**
 * Is there a newer RAGStation release? Pure logic with no DOM, so it can be tested on its own: the panel's browser asks
 * GitHub's public releases API (release.latestReleaseApi from GET /v1/admin/server-info); the server sends nothing.
 */

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** "v0.3.0" or "0.3.0" as [major, minor, patch]; null for anything else (pre-releases, other tags). */
export function parseVersion(text) {
    const match = VERSION_PATTERN.exec(String(text ?? ""));
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** True when `candidate` is a higher major.minor.patch than `running`; false when either is not a plain version. */
export function isNewerVersion(candidate, running) {
    const next = parseVersion(candidate);
    const current = parseVersion(running);
    if (!next || !current) return false;
    for (let index = 0; index < 3; index += 1) {
        if (next[index] !== current[index]) return next[index] > current[index];
    }
    return false;
}

/**
 * The newer release in a GitHub "latest release" response as { version, url }, else null. `url` is the response's
 * html_url only when it points into this project's releases (release.releasesUrl); otherwise the releases list.
 */
export function newerRelease(response, runningVersion, releasesUrl) {
    const tag = response && typeof response === "object" ? response.tag_name : null;
    if (typeof tag !== "string" || !isNewerVersion(tag, runningVersion)) return null;
    const htmlUrl = typeof response.html_url === "string" ? response.html_url : "";
    return {
        version: tag.replace(/^v/, ""),
        url: htmlUrl.startsWith(`${releasesUrl}/`) ? htmlUrl : releasesUrl,
    };
}

/** Asks GitHub once, without credentials. Any failure (offline, rate limit, blocked, bad JSON) is "nothing newer". */
export async function fetchNewerRelease(release, runningVersion, fetchImpl = globalThis.fetch) {
    try {
        const response = await fetchImpl(release.latestReleaseApi, {
            headers: { Accept: "application/vnd.github+json" },
            credentials: "omit",
        });
        if (!response.ok) return null;
        return newerRelease(await response.json(), runningVersion, release.releasesUrl);
    } catch {
        return null;
    }
}
