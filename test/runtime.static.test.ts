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
      path.resolve(process.cwd(), "ragstation_mimarisi.md"),
      path.resolve(process.cwd(), "test_frontend/index.html"),
      path.resolve(process.cwd(), "config/rag.config.yaml"),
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

  it("keeps cleanup and backpressure settings visible in runtime config", async () => {
    const configContent = await fs.readFile(path.resolve(process.cwd(), "config/rag.config.yaml"), "utf8");

    assert.match(configContent, /cleanup:\s*[\r\n]+\s+retentionMs:\s*3600000/);
    // Limits are operator choices too (the shipped file has the schema defaults); lock presence, not value.
    assert.match(configContent, /limits:\s*[\r\n]+\s+maxConcurrentEmbeddings:\s*\d+/);
    assert.match(configContent, /maxConcurrentGenerations:\s*\d+/);
    // Toggles below are operator choices written by `npm run onboard`; lock presence, not value.
    assert.match(configContent, /rateLimit:\s*[\r\n]+\s+enabled:\s*(true|false)/);
    assert.match(configContent, /windowMs:\s*60000/);
    assert.match(configContent, /maxRequestsPerWindow:\s*60/);
    // adminAuth.enabled / users are operator choices written by `npm run onboard`;
    // lock that the section is present, not which value is shipped.
    assert.match(configContent, /adminAuth:\s*[\r\n]+\s+enabled:\s*(true|false)/);
    assert.match(configContent, /sessionSecretEnvVar:\s*RAG_ADMIN_SESSION_SECRET/);
    assert.match(configContent, /\n\s+users:/);
    assert.match(configContent, /observability:\s*[\r\n]+\s+includeDebugTimings:\s*(true|false)/);
  });

  it("documents request rate limiting and debug latency contracts", async () => {
    const readme = await fs.readFile(path.resolve(process.cwd(), "README.md"), "utf8");
    const operations = await fs.readFile(path.resolve(process.cwd(), "docs/operations.md"), "utf8");
    const architecture = await fs.readFile(
      path.resolve(process.cwd(), "ragstation_mimarisi.md"),
      "utf8",
    );

    assert.match(readme, /RATE_LIMIT_EXCEEDED/);
    assert.match(operations, /RATE_LIMIT_EXCEEDED/);
    assert.match(operations, /includeDebugTimings/);
    assert.match(architecture, /RATE_LIMIT_EXCEEDED/);
    assert.match(architecture, /includeDebugTimings/);
  });

  it("keeps the onboarding config flow aligned with rate-limit and observability settings", async () => {
    const onboard = await fs.readFile(path.resolve(process.cwd(), "src/admin/onboard.ts"), "utf8");
    const adminAuth = await fs.readFile(path.resolve(process.cwd(), "src/http/adminAuth.ts"), "utf8");

    assert.match(onboard, /rateLimit\.enabled/);
    assert.match(onboard, /rateLimit\.windowMs/);
    assert.match(onboard, /rateLimit\.maxRequestsPerWindow/);
    assert.match(onboard, /observability\.includeDebugTimings/);
    assert.match(onboard, /adminAuth\.enabled/);
    assert.match(onboard, /adminAuth\.sessionSecretValue/);
    assert.match(onboard, /adminAuth\.users\[0\]\.password/);
    assert.match(onboard, /adminAuth\.sessionSecretEnvVar/);
    assert.match(onboard, /adminAuth\.sessionSecretConfigured/);
    assert.match(onboard, /adminAuth\.users/);
    assert.match(onboard, /defaultAdminSessionSecretFilePath/);
    assert.match(onboard, /writeAdminSessionSecretFile/);
    assert.match(onboard, /validateAdminAuthConfig/);
    // Embedding: explicit provider choice (builtin | openai-compatible); no Ollama-only setup anymore.
    assert.match(onboard, /"Embedding provider for new collections"/);
    assert.match(onboard, /"embedding\.baseUrl"/);
    assert.match(onboard, /defaultEmbeddingApiKeyFilePath/);
    assert.match(onboard, /downloaded on the first indexing/);
    assert.doesNotMatch(onboard, /ollamaEmbeddingModel|ollamaBaseUrl/);
    // Optional chat LLM: base URL + model + API key (stored in .local, never in the YAML).
    assert.match(onboard, /"chat\.baseUrl"/);
    assert.match(onboard, /"chat\.model"/);
    assert.match(onboard, /defaultChatApiKeyFilePath/);
    assert.match(onboard, /checkChatProvider/);
    assert.doesNotMatch(onboard, /ollamaChatModel/);
    assert.match(onboard, /\/admin\/login/);
    assert.match(onboard, /\/test-frontend\//);
    assert.match(onboard, /admin panel or the admin API\/job flow/i);
    assert.match(onboard, /admin:hash-password/);
    assert.match(adminAuth, /defaultAdminSessionSecretFilePath = "\.local\/rag_admin_session\.secret"/);
    assert.match(adminAuth, /export function validateAdminAuthConfig/);
    assert.doesNotMatch(onboard, /request rate limiting: not enabled yet/i);
  });
});
