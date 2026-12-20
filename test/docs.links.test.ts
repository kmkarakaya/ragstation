import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { anchorsOf } from "./helpers/markdownAnchors.js";

/**
 * Every relative link in the docs points at a file that exists and, with an #anchor, at a heading in it. The docs
 * link to each fact's one home instead of repeating it, so a renamed heading or moved file must not break a link.
 *
 * The released sections of CHANGELOG.md are the one exception: a released entry stays as it was released, so when a
 * later release removes the route or heading it names, the entry cannot be reworded to drop the link. Those links
 * are not checked; the removal is said under `## Unreleased`, which is checked like any other doc.
 */

const root = process.cwd();

/** A released section: its heading is the version RELEASING.md asks for, `## X.Y.Z (YYYY-MM-DD)`. */
const releasedSection = /^## \d/;

/**
 * The links of the CHANGELOG outside its released sections: the intro and `## Unreleased`, which are current text.
 * A released section is dropped whole, heading and body, so a link inside it is never seen.
 */
function linksOutsideReleasedSections(changelog: string): string[] {
  const links: string[] = [];
  let current: string[] = [];
  let released = false;
  const flush = () => { if (!released) links.push(...linksOf(current.join("\n"))); };
  for (const line of changelog.split(/\r?\n/)) {
    if (/^## /.test(line)) {
      flush();
      current = [line];
      released = releasedSection.test(line);
      continue;
    }
    current.push(line);
  }
  flush();
  return links;
}

async function markdownFiles(): Promise<string[]> {
  const docs = (await fs.readdir(path.join(root, "docs"))).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`);
  return ["README.md", "CHANGELOG.md", "CLAUDE.md", "AGENTS.md", "RELEASING.md", "test_frontend/README.md", ...docs];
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
      const links = file === "CHANGELOG.md" ? linksOutsideReleasedSections(content) : linksOf(content);
      for (const link of links) {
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
