import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const stalePattern = /data\.indexSampleSize|rag\.retrievalK|chroma\.collection|\/rag\/query|\/rag\/retrieve/;

async function listFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      return listFiles(fullPath);
    }

    return entry.isFile() ? [fullPath] : [];
  }));

  return nested.flat();
}

describe("runtime static contract", () => {
  it("does not keep stale endpoints or config paths in product files", async () => {
    const srcFiles = (await listFiles(path.resolve(process.cwd(), "src")))
      .filter((filePath) => filePath.endsWith(".ts"));
    const productFiles = [
      ...srcFiles,
      path.resolve(process.cwd(), "README.md"),
      path.resolve(process.cwd(), "docs/architecture.md"),
      path.resolve(process.cwd(), "test_frontend/index.html"),
      path.resolve(process.cwd(), "docker-compose.yml"),
      path.resolve(process.cwd(), ".env.example"),
    ];

    for (const filePath of productFiles) {
      const content = await fs.readFile(filePath, "utf8");
      assert.equal(
        stalePattern.test(content),
        false,
        `Found stale runtime or product string in ${path.relative(process.cwd(), filePath)}`,
      );
    }
  });

  it("documents request rate limiting and the timings contract", async () => {
    const readme = await fs.readFile(path.resolve(process.cwd(), "README.md"), "utf8");
    const operations = await fs.readFile(path.resolve(process.cwd(), "docs/operations.md"), "utf8");
    const architecture = await fs.readFile(
      path.resolve(process.cwd(), "docs/architecture.md"),
      "utf8",
    );

    assert.match(readme, /RATE_LIMIT_EXCEEDED/);
    assert.match(operations, /RATE_LIMIT_EXCEEDED/);
    assert.match(operations, /timings/);
    assert.doesNotMatch(operations, /includeDebugTimings|debug\.latency/);
    assert.match(architecture, /RATE_LIMIT_EXCEEDED/);
    assert.doesNotMatch(architecture, /includeDebugTimings|debug\.latency/);
  });

  it("keeps no admin secret or user list outside the registry: the session secret is made per process", async () => {
    const adminAuth = await fs.readFile(path.resolve(process.cwd(), "src/http/adminAuth.ts"), "utf8");
    assert.match(adminAuth, /const secret = randomBytes\(32\)/);
    assert.doesNotMatch(adminAuth, /\.local\/|RAG_ADMIN_SESSION_SECRET|readSecretFile/);
    const pkg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8"));
    assert.equal(pkg.scripts["admin:hash-password"], undefined);
    assert.equal(typeof pkg.scripts["admin:reset-password"], "string");
  });

  it("has no onboarding CLI: setup happens in the admin panel", async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8"));
    assert.equal(pkg.scripts.onboard, undefined);
    await assert.rejects(fs.access(path.resolve(process.cwd(), "src/admin/onboard.ts")));
  });

  it("says how a switch to another database is done in .env.example, and copies what it should", async () => {
    const env = await fs.readFile(path.resolve(process.cwd(), ".env.example"), "utf8");
    assert.match(env, /^RAG_VECTOR_STORE_PREVIOUS=/m);
    // The three "To keep the vectors in X instead" steps must not promise a re-embed of every file any more.
    assert.doesNotMatch(env, /indexed again in the new one/);
    const copies = env.match(/then each re-index copies the stored vectors instead/g) ?? [];
    assert.equal(copies.length, 3, "one exception per database a server can switch to");
    assert.match(env, /docs\/configuration\.md\r?\n# \("Switching a server to another database"\)/);
  });
});
