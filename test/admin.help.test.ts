import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { anchorsOf } from "./helpers/markdownAnchors.js";

type Topic = { label: string; path: string };
type HelpTopics = { sidebar: Topic[]; views: Record<string, Topic>; tabs: Record<string, Topic> };

// The panel module is plain browser JavaScript without types; loaded by URL so the test type-check does not need them.
const { HELP_TOPICS } = (await import(pathToFileURL(path.resolve(process.cwd(), "admin", "js", "helpTopics.js")).href)) as { HELP_TOPICS: HelpTopics };

/** The panel's Help links go to the documentation of the running version: every file and heading they name must exist. */
describe("panel help topics", () => {
  const topics = [...HELP_TOPICS.sidebar, ...Object.values(HELP_TOPICS.views), ...Object.values(HELP_TOPICS.tabs)];

  it("name a label and a repository path each", () => {
    assert.ok(topics.length > 0);
    for (const topic of topics) {
      assert.ok(topic.label.trim().length > 0, JSON.stringify(topic));
      assert.match(topic.path, /^[A-Za-z0-9_./-]+\.md(#[a-z0-9_-]+)?$/, `${topic.label}: path`);
    }
  });

  it("have a topic for every view and every collection tab of the panel", async () => {
    const html = await fs.readFile(path.resolve(process.cwd(), "admin", "index.html"), "utf8");
    const views = [...html.matchAll(/\bdata-view="([^"]+)"/g)].map((match) => match[1]);
    const tabs = [...html.matchAll(/\bdata-tab="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(views.length > 0 && tabs.length > 0);
    assert.deepEqual([...new Set(views)].sort(), Object.keys(HELP_TOPICS.views).sort());
    assert.deepEqual([...new Set(tabs)].sort(), Object.keys(HELP_TOPICS.tabs).sort());
  });

  it("point at files that exist and at headings that exist", async () => {
    const broken: string[] = [];
    for (const topic of topics) {
      const [file, anchor] = topic.path.split("#");
      let content: string;
      try {
        content = await fs.readFile(path.resolve(process.cwd(), file), "utf8");
      } catch {
        broken.push(`${topic.label}: ${topic.path} (no such file)`);
        continue;
      }
      if (anchor && !anchorsOf(content).has(anchor)) broken.push(`${topic.label}: ${topic.path} (no such heading)`);
    }
    assert.deepEqual(broken, []);
  });
});
