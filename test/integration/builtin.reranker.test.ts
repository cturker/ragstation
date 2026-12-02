import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import { config } from "../../src/config.js";
import { isModelCached } from "../../src/embeddings/builtin.js";
import { BuiltinReranker, closeRerankModels, rerankModelState } from "../../src/reranking/builtinReranker.js";
import { DEFAULT_BUILTIN_RERANK_MODEL, getBuiltinRerankModelSpec } from "../../src/reranking/models.js";

// Real built-in rerank model: downloads ~300 MB into embedding.cacheDir on the first run, so it is opt-in.
const enabled = process.env.RAG_TEST_BUILTIN === "1";

describe("built-in rerank model (RAG_TEST_BUILTIN=1)", { skip: !enabled && "set RAG_TEST_BUILTIN=1 to download and run the real built-in rerank model" }, () => {
  after(() => closeRerankModels());

  it("scores passages 0-1 in its worker and puts the passage that answers the question first", async () => {
    const spec = getBuiltinRerankModelSpec(DEFAULT_BUILTIN_RERANK_MODEL);
    assert.ok(spec);
    const reranker = new BuiltinReranker({ model: DEFAULT_BUILTIN_RERANK_MODEL, cacheDir: config.embedding.cacheDir, threads: config.embedding.builtinThreads });

    const documents = [
      new Document({ pageContent: "Çanakkale geçilmez, düşman kalesine yaklaşamaz.", metadata: { id: "unrelated-tr" } }),
      new Document({ pageContent: "The office cafeteria serves lunch between noon and two.", metadata: { id: "unrelated-en" } }),
      new Document({ pageContent: "Yıllık izin hakkı, bir yılını dolduran çalışan için 14 iş günüdür.", metadata: { id: "answer" } }),
    ];
    const ranked = await reranker.compressDocuments(documents, "Çalışanların yıllık izni kaç gün?");

    assert.equal(ranked.length, 3);
    assert.equal(ranked[0].metadata.id, "answer");
    for (const document of ranked) {
      assert.ok(document.metadata.relevanceScore >= 0 && document.metadata.relevanceScore <= 1);
    }
    assert.ok(ranked[0].metadata.relevanceScore > ranked[2].metadata.relevanceScore);
    assert.equal(isModelCached(spec, config.embedding.cacheDir), true);
    assert.equal(rerankModelState(DEFAULT_BUILTIN_RERANK_MODEL, config.embedding.cacheDir).state, "ready");
  });
});
