import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * Every relative link in the docs points at a file that exists and, with an #anchor, at a heading in it. The docs
 * link to each fact's one home instead of repeating it, so a renamed heading or moved file must not break a link.
 */

const root = process.cwd();

async function markdownFiles(): Promise<string[]> {
  const docs = (await fs.readdir(path.join(root, "docs"))).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`);
  return ["README.md", "CHANGELOG.md", "CLAUDE.md", "AGENTS.md", "test_frontend/README.md", ...docs];
}

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, -1/-2 for repeats. */
function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const text = heading[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "");
    const base = text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function linksOf(markdown: string): string[] {
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  return [...withoutCode.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => match[1]);
}

describe("documentation links", () => {
  it("point at files that exist and at headings that exist", async () => {
    const broken: string[] = [];
    const anchorCache = new Map<string, Set<string>>();
    const anchorsFor = async (file: string) => {
      if (!anchorCache.has(file)) anchorCache.set(file, anchorsOf(await fs.readFile(file, "utf8")));
      return anchorCache.get(file)!;
    };

    for (const file of await markdownFiles()) {
      const source = path.join(root, file);
      const content = await fs.readFile(source, "utf8");
      for (const link of linksOf(content)) {
        if (/^(https?:|mailto:)/.test(link)) continue;
        const [target, anchor] = link.split("#");
        const targetFile = target ? path.resolve(path.dirname(source), decodeURIComponent(target)) : source;
        try {
          await fs.stat(targetFile);
        } catch {
          broken.push(`${file}: ${link} (no such file)`);
          continue;
        }
        if (anchor && targetFile.endsWith(".md") && !(await anchorsFor(targetFile)).has(anchor.toLowerCase())) {
          broken.push(`${file}: ${link} (no such heading)`);
        }
      }
    }
    assert.deepEqual(broken, []);
  });
});
