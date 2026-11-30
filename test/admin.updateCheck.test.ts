import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

type Release = { latestReleaseApi: string; releasesUrl: string };
type Found = { version: string; url: string } | null;
type UpdateCheck = {
  parseVersion: (text: unknown) => number[] | null;
  isNewerVersion: (candidate: unknown, running: unknown) => boolean;
  newerRelease: (response: unknown, running: string, releasesUrl: string) => Found;
  fetchNewerRelease: (release: Release, running: string, fetchImpl: (url: string, init: any) => Promise<any>) => Promise<Found>;
};

// The panel module is plain browser JavaScript without types; loaded by URL so the test type-check does not need them.
const panelModule = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "updateCheck.js")).href;
const { parseVersion, isNewerVersion, newerRelease, fetchNewerRelease } = (await import(panelModule)) as UpdateCheck;

const RELEASES = "https://github.com/kmkarakaya/ragstation/releases";
const release: Release = { latestReleaseApi: "https://api.github.com/repos/kmkarakaya/ragstation/releases/latest", releasesUrl: RELEASES };

describe("panel update check", () => {
  it("parses plain versions only", () => {
    assert.deepEqual(parseVersion("v0.3.0"), [0, 3, 0]);
    assert.deepEqual(parseVersion("12.0.10"), [12, 0, 10]);
    for (const bad of ["", "v1.2", "1.2.3-rc1", "v1.2.3.4", "latest", " v1.2.3", null, undefined, 3]) assert.equal(parseVersion(bad), null, String(bad));
  });

  it("compares major, minor and patch numerically", () => {
    assert.equal(isNewerVersion("v0.3.0", "0.2.1"), true);
    assert.equal(isNewerVersion("0.2.2", "0.2.1"), true);
    assert.equal(isNewerVersion("1.0.0", "0.9.9"), true);
    assert.equal(isNewerVersion("0.10.0", "0.9.0"), true, "numeric, not alphabetical");
    assert.equal(isNewerVersion("0.2.1", "0.2.1"), false);
    assert.equal(isNewerVersion("v0.2.0", "0.2.1"), false);
    assert.equal(isNewerVersion("0.9.9", "1.0.0"), false);
    assert.equal(isNewerVersion("v0.3.0-beta", "0.2.1"), false);
    assert.equal(isNewerVersion("v0.3.0", "unknown"), false);
  });

  it("takes the release url only from this project's releases", () => {
    assert.deepEqual(newerRelease({ tag_name: "v0.3.0", html_url: `${RELEASES}/tag/v0.3.0` }, "0.2.1", RELEASES), { version: "0.3.0", url: `${RELEASES}/tag/v0.3.0` });
    assert.deepEqual(newerRelease({ tag_name: "v0.3.0", html_url: "https://evil.example/releases/tag/v0.3.0" }, "0.2.1", RELEASES), { version: "0.3.0", url: RELEASES });
    assert.deepEqual(newerRelease({ tag_name: "v0.3.0", html_url: `${RELEASES}-evil/x` }, "0.2.1", RELEASES), { version: "0.3.0", url: RELEASES });
    assert.deepEqual(newerRelease({ tag_name: "v0.3.0" }, "0.2.1", RELEASES), { version: "0.3.0", url: RELEASES });
    assert.equal(newerRelease({ tag_name: "v0.2.1", html_url: `${RELEASES}/tag/v0.2.1` }, "0.2.1", RELEASES), null);
    assert.equal(newerRelease({ tag_name: "nightly" }, "0.2.1", RELEASES), null);
    assert.equal(newerRelease(null, "0.2.1", RELEASES), null);
    assert.equal(newerRelease("v9.9.9", "0.2.1", RELEASES), null);
  });

  it("asks GitHub without credentials and shows nothing on any failure", async () => {
    let seen: { url: string; init: any } | undefined;
    const ok = async (url: string, init: any) => {
      seen = { url, init };
      return { ok: true, json: async () => ({ tag_name: "v0.3.0", html_url: `${RELEASES}/tag/v0.3.0` }) };
    };
    assert.deepEqual(await fetchNewerRelease(release, "0.2.1", ok), { version: "0.3.0", url: `${RELEASES}/tag/v0.3.0` });
    assert.equal(seen!.url, release.latestReleaseApi);
    assert.equal(seen!.init.headers.Accept, "application/vnd.github+json");
    assert.equal(seen!.init.credentials, "omit");

    assert.equal(await fetchNewerRelease(release, "0.2.1", async () => { throw new Error("offline"); }), null);
    assert.equal(await fetchNewerRelease(release, "0.2.1", async () => ({ ok: false, json: async () => ({ tag_name: "v9.0.0" }) })), null, "rate limit");
    assert.equal(await fetchNewerRelease(release, "0.2.1", async () => ({ ok: true, json: async () => { throw new SyntaxError("bad json"); } })), null);
  });
});
