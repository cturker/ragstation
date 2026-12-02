import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../src/http/errors.js";
import { checkHubModel, isValidModelId, type HubFetch } from "../src/localModels/huggingFace.js";

const MB = 1024 * 1024;
const HUB = "https://huggingface.co";

type Sibling = { rfilename: string; size?: number };

/** Serves JSON by URL: the model info and the files under resolve/main; anything else is a 404. */
function fakeHub(id: string, info: Record<string, unknown> | null, files: Record<string, unknown> = {}): { fetch: HubFetch; urls: string[] } {
  const urls: string[] = [];
  const fetch: HubFetch = async (url) => {
    urls.push(url);
    if (info && url === `${HUB}/api/models/${id}?blobs=true`) return { ok: true, status: 200, json: async () => ({ id, ...info }) };
    for (const [file, body] of Object.entries(files)) {
      if (url === `${HUB}/${id}/resolve/main/${file}`) return { ok: true, status: 200, json: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetch, urls };
}

const base: Sibling[] = [
  { rfilename: "config.json", size: 1000 },
  { rfilename: "tokenizer.json", size: 2000 },
];
const q8: Sibling = { rfilename: "onnx/model_quantized.onnx", size: 10 * MB };
const fp32: Sibling = { rfilename: "onnx/model.onnx", size: 40 * MB };

function info(siblings: Sibling[], extra: Record<string, unknown> = {}) {
  return { private: false, gated: false, pipeline_tag: "feature-extraction", tags: ["transformers.js"], cardData: { license: "mit" }, siblings, ...extra };
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the check to be refused");
}

async function notSupported(promise: Promise<unknown>, pattern?: RegExp): Promise<void> {
  const error = await rejection(promise);
  assert.equal(error.statusCode, 400);
  assert.equal(error.code, "RETRIEVAL_MODEL_NOT_SUPPORTED");
  if (pattern) assert.match(error.message, pattern);
}

describe("isValidModelId", () => {
  it("accepts owner/name ids", () => {
    for (const id of ["Xenova/multilingual-e5-small", "onnx-community/embeddinggemma-2-ONNX", "a1/b.c_d-e"]) assert.equal(isValidModelId(id), true, id);
  });

  it("rejects anything else", () => {
    for (const id of ["../x", "a", "a/b/c", "a/..", "..", "a/../b", "/a", "a/", "a b/c", "a/b?x=1", "-a/b", ""]) assert.equal(isValidModelId(id), false, id);
  });
});

describe("checkHubModel: refusals", () => {
  it("refuses an invalid id without asking the hub", async () => {
    const hub = fakeHub("x/y", info([...base, q8]));
    await notSupported(checkHubModel("../x", "embedding", { fetch: hub.fetch }), /not a Hugging Face model id/);
    assert.equal(hub.urls.length, 0);
  });

  it("refuses a model the hub does not know (404)", async () => {
    const hub = fakeHub("acme/none", null);
    await notSupported(checkHubModel("acme/none", "embedding", { fetch: hub.fetch }), /not found/);
  });

  it("refuses private and disabled models", async () => {
    await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { private: true })).fetch }), /not public/);
    await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { disabled: true })).fetch }), /not public/);
  });

  for (const gated of ["auto", "manual", true]) {
    it(`refuses a gated model (${JSON.stringify(gated)})`, async () => {
      await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { gated })).fetch }), /gated/);
    });
  }

  it("does not treat gated false as gated", async () => {
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { gated: false })).fetch });
    assert.equal(check.model, "acme/m");
  });

  it("refuses a model without tokenizer.json or config.json", async () => {
    await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([base[0], q8])).fetch }), /tokenizer\.json/);
    await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([base[1], q8])).fetch }), /config\.json/);
  });

  it("refuses a model without ONNX weights", async () => {
    await notSupported(checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, { rfilename: "pytorch_model.bin", size: MB }])).fetch }), /no ONNX weights/);
  });

  it("answers 502 MODEL_HUB_UNREACHABLE when the fetch throws", async () => {
    const fetch: HubFetch = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
    const error = await rejection(checkHubModel("acme/m", "embedding", { fetch }));
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, "MODEL_HUB_UNREACHABLE");
    assert.match(error.message, /ENOTFOUND/);
  });

  it("answers 502 MODEL_HUB_UNREACHABLE on an HTTP 500", async () => {
    const fetch: HubFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const error = await rejection(checkHubModel("acme/m", "embedding", { fetch }));
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, "MODEL_HUB_UNREACHABLE");
    assert.match(error.message, /500/);
  });
});

describe("checkHubModel: files and size", () => {
  it("chooses q8 when the quantized file exists, even if model.onnx exists too", async () => {
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, fp32, q8])).fetch });
    assert.equal(check.dtype, "q8");
    assert.deepEqual(check.files, ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"]);
    assert.ok(!check.warnings.some((warning) => /quantized/.test(warning)));
  });

  it("falls back to fp32 with a warning", async () => {
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, fp32])).fetch });
    assert.equal(check.dtype, "fp32");
    assert.deepEqual(check.files, ["config.json", "tokenizer.json", "onnx/model.onnx"]);
    assert.ok(check.warnings.some((warning) => /no quantized/.test(warning)));
  });

  it("includes _data files of the chosen weights (sorted) and not those of the other weights", async () => {
    const siblings: Sibling[] = [
      ...base,
      { rfilename: "onnx/model.onnx_data", size: 5 * MB },
      { rfilename: "onnx/model_quantized.onnx_data_1", size: 3 * MB },
      { rfilename: "onnx/model_quantized.onnx_data", size: 2 * MB },
      q8,
      fp32,
    ];
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info(siblings)).fetch });
    assert.deepEqual(check.files, [
      "config.json",
      "tokenizer.json",
      "onnx/model_quantized.onnx",
      "onnx/model_quantized.onnx_data",
      "onnx/model_quantized.onnx_data_1",
    ]);
    // 10 MB + 2 MB + 3 MB + 3000 bytes of json, rounded up.
    assert.equal(check.sizeMb, 16);
  });

  it("computes sizeMb as the rounded-up total of the chosen files, at least 1", async () => {
    const exact = await checkHubModel("acme/m", "embedding", {
      fetch: fakeHub("acme/m", info([{ rfilename: "config.json", size: 0 }, { rfilename: "tokenizer.json", size: 0 }, { rfilename: "onnx/model_quantized.onnx", size: 7 * MB }])).fetch,
    });
    assert.equal(exact.sizeMb, 7);
    const tiny = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([{ rfilename: "config.json" }, { rfilename: "tokenizer.json" }, { rfilename: "onnx/model_quantized.onnx" }])).fetch });
    assert.equal(tiny.sizeMb, 1);
    const over = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, { rfilename: "onnx/model_quantized.onnx", size: 7 * MB }])).fetch });
    assert.equal(over.sizeMb, 8);
  });

  it("includes tokenizer_config.json when present", async () => {
    const siblings: Sibling[] = [...base, { rfilename: "tokenizer_config.json", size: 500 }, q8];
    const hub = fakeHub("acme/m", info(siblings), { "tokenizer_config.json": {} });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.deepEqual(check.files, ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"]);
  });

  it("warns about a very large download", async () => {
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, { rfilename: "onnx/model_quantized.onnx", size: 1500 * MB }])).fetch });
    assert.ok(check.warnings.some((warning) => /large/.test(warning)));
  });

  it("reads the license from cardData, else from a license: tag, else null", async () => {
    const fromCard = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8])).fetch });
    assert.equal(fromCard.license, "mit");
    const fromTag = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { cardData: undefined, tags: ["transformers.js", "license:apache-2.0"] })).fetch });
    assert.equal(fromTag.license, "apache-2.0");
    const none = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { cardData: undefined })).fetch });
    assert.equal(none.license, null);
  });
});

describe("checkHubModel: warnings", () => {
  it("warns when the pipeline tag does not fit the kind", async () => {
    const embedding = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { pipeline_tag: "text-classification" })).fetch });
    assert.ok(embedding.warnings.some((warning) => /"text-classification"/.test(warning) && /embedding/.test(warning)));
    assert.equal(embedding.pipelineTag, "text-classification");

    const rerank = await checkHubModel("acme/m", "rerank", {
      fetch: fakeHub("acme/m", info([...base, q8], { pipeline_tag: "feature-extraction" }), { "config.json": { architectures: ["BertForSequenceClassification"], num_labels: 1 } }).fetch,
    });
    assert.ok(rerank.warnings.some((warning) => /"feature-extraction"/.test(warning) && /reranking/.test(warning)));
  });

  it("does not warn for a fitting tag (sentence-similarity for embedding, text-ranking for rerank)", async () => {
    const embedding = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { pipeline_tag: "sentence-similarity" })).fetch });
    assert.deepEqual(embedding.warnings, []);
    const rerank = await checkHubModel("acme/m", "rerank", {
      fetch: fakeHub("acme/m", info([...base, q8], { pipeline_tag: "text-ranking" }), { "config.json": { architectures: ["XLMRobertaForSequenceClassification"], num_labels: 1 } }).fetch,
    });
    assert.deepEqual(rerank.warnings, []);
  });

  it("warns when the transformers.js tag is missing", async () => {
    const check = await checkHubModel("acme/m", "embedding", { fetch: fakeHub("acme/m", info([...base, q8], { tags: ["onnx"] })).fetch });
    assert.ok(check.warnings.some((warning) => /transformers\.js/.test(warning)));
  });
});

describe("checkHubModel: embedding suggestions", () => {
  const withFiles = (extra: Sibling[]) => [...base, q8, ...extra];

  it("reads cls pooling from 1_Pooling/config.json", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "1_Pooling/config.json" }])), { "1_Pooling/config.json": { pooling_mode_cls_token: true, pooling_mode_mean_tokens: false } });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.equal(check.pooling, "cls");
    assert.equal(check.suggestionsFrom, "model files");
    assert.equal(check.queryPrefix, "");
    assert.equal(check.documentPrefix, "");
    assert.equal(check.maxLength, null);
  });

  it("reads last-token pooling from 1_Pooling/config.json", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "1_Pooling/config.json" }])), { "1_Pooling/config.json": { pooling_mode_cls_token: false, pooling_mode_mean_tokens: false, pooling_mode_lasttoken: true } });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.equal(check.pooling, "last_token");
    assert.equal(check.suggestionsFrom, "model files");
    assert.deepEqual(check.warnings, []);
  });

  it("suggests last-token pooling and the instruction prefix for a Qwen3-Embedding id", async () => {
    const id = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
    const check = await checkHubModel(id, "embedding", { fetch: fakeHub(id, info([...base, q8])).fetch });
    assert.equal(check.pooling, "last_token");
    assert.equal(check.queryPrefix, "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:");
    assert.equal(check.documentPrefix, "");
    assert.equal(check.suggestionsFrom, "model family");
  });

  it("warns when 1_Pooling/config.json asks for a pooling that is not supported", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "1_Pooling/config.json" }])), { "1_Pooling/config.json": { pooling_mode_cls_token: false, pooling_mode_mean_tokens: false, pooling_mode_max_tokens: true } });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.equal(check.pooling, "mean");
    assert.ok(check.warnings.some((warning) => warning.includes("(max_tokens) is not supported; mean is suggested")));
  });

  it("reads mean pooling from 1_Pooling/config.json", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "1_Pooling/config.json" }])), { "1_Pooling/config.json": { pooling_mode_cls_token: false, pooling_mode_mean_tokens: true } });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.equal(check.pooling, "mean");
    assert.equal(check.suggestionsFrom, "model files");
  });

  it("reads query and document prefixes from config_sentence_transformers.json", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "1_Pooling/config.json" }, { rfilename: "config_sentence_transformers.json" }])), {
      "1_Pooling/config.json": { pooling_mode_cls_token: true },
      "config_sentence_transformers.json": { prompts: { query: "Q: ", document: "D: " } },
    });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.deepEqual([check.pooling, check.queryPrefix, check.documentPrefix, check.suggestionsFrom], ["cls", "Q: ", "D: ", "model files"]);
  });

  it("accepts a passage prompt as the document prefix", async () => {
    const hub = fakeHub("acme/m", info(withFiles([{ rfilename: "config_sentence_transformers.json" }])), {
      "config_sentence_transformers.json": { prompts: { query: "query: ", passage: "passage: " } },
    });
    const check = await checkHubModel("acme/m", "embedding", { fetch: hub.fetch });
    assert.equal(check.queryPrefix, "query: ");
    assert.equal(check.documentPrefix, "passage: ");
    assert.equal(check.suggestionsFrom, "model files");
    // No pooling file: the default (no family match for this id) fills in.
    assert.equal(check.pooling, "mean");
  });

  it("falls back to the model family for an e5 id", async () => {
    const check = await checkHubModel("intfloat/multilingual-e5-small", "embedding", { fetch: fakeHub("intfloat/multilingual-e5-small", info([...base, q8])).fetch });
    assert.deepEqual([check.pooling, check.queryPrefix, check.documentPrefix, check.suggestionsFrom], ["mean", "query: ", "passage: ", "model family"]);
  });

  it("falls back to mean pooling, no prefixes and the default source for an unknown model", async () => {
    const check = await checkHubModel("acme/unknown-thing", "embedding", { fetch: fakeHub("acme/unknown-thing", info([...base, q8])).fetch });
    assert.deepEqual([check.pooling, check.queryPrefix, check.documentPrefix, check.suggestionsFrom], ["mean", "", "", "default"]);
  });

  it("falls back to the family when a listed file cannot be read", async () => {
    const hub = fakeHub("intfloat/multilingual-e5-small", info([...base, q8, { rfilename: "1_Pooling/config.json" }]));
    const check = await checkHubModel("intfloat/multilingual-e5-small", "embedding", { fetch: hub.fetch });
    assert.equal(check.suggestionsFrom, "model family");
    assert.equal(check.queryPrefix, "query: ");
  });
});

describe("checkHubModel: settings from the original model", () => {
  const onnx = "onnx-community/acme-embed-ONNX";
  const original = "acme/acme-embed";
  const onnxInfo = (baseModel: unknown) => info([...base, q8], { cardData: { license: "mit", base_model: baseModel } });

  /** The hub for the ONNX copy plus the files of other repositories, by "owner/name/file". */
  function withBase(files: Record<string, unknown>, baseModel: unknown) {
    const own = fakeHub(onnx, onnxInfo(baseModel));
    const urls: string[] = [];
    const fetch: HubFetch = async (url, init) => {
      urls.push(url);
      for (const [key, body] of Object.entries(files)) {
        if (url === `${HUB}/${key.split("::")[0]}/resolve/main/${key.split("::")[1]}`) return { ok: true, status: 200, json: async () => body };
      }
      return own.fetch(url, init);
    };
    return { fetch, urls };
  }

  it("reads pooling and prefixes from the base model when the repository has no files", async () => {
    const hub = withBase({
      [`${original}::1_Pooling/config.json`]: { pooling_mode_cls_token: true },
      [`${original}::config_sentence_transformers.json`]: { prompts: { query: "Q: ", document: "D: " } },
    }, original);
    const check = await checkHubModel(onnx, "embedding", { fetch: hub.fetch });
    assert.deepEqual([check.pooling, check.queryPrefix, check.documentPrefix, check.suggestionsFrom], ["cls", "Q: ", "D: ", "original model files"]);
  });

  it("takes the first valid id of a base_model list", async () => {
    const hub = withBase({ [`${original}::1_Pooling/config.json`]: { pooling_mode_lasttoken: true } }, ["not a model id", original, "other/thing"]);
    const check = await checkHubModel(onnx, "embedding", { fetch: hub.fetch });
    assert.equal(check.pooling, "last_token");
    assert.equal(check.suggestionsFrom, "original model files");
    assert.ok(!hub.urls.some((url) => url.includes("other/thing")));
  });

  it("prefers the repository's own files over the base model", async () => {
    const own = fakeHub(onnx, info([...base, q8, { rfilename: "1_Pooling/config.json" }], { cardData: { base_model: original } }), { "1_Pooling/config.json": { pooling_mode_mean_tokens: true } });
    const check = await checkHubModel(onnx, "embedding", { fetch: own.fetch });
    assert.equal(check.suggestionsFrom, "model files");
    assert.ok(!own.urls.some((url) => url.includes(original)));
  });

  it("falls back to the family when the base model has no such files either", async () => {
    const id = "Xenova/multilingual-e5-small";
    const hub = fakeHub(id, info([...base, q8], { cardData: { base_model: "intfloat/multilingual-e5-small" } }));
    const check = await checkHubModel(id, "embedding", { fetch: hub.fetch });
    assert.deepEqual([check.pooling, check.queryPrefix, check.suggestionsFrom], ["mean", "query: ", "model family"]);
    assert.ok(hub.urls.some((url) => url.includes("intfloat/multilingual-e5-small/resolve/main/1_Pooling/config.json")));
  });

  it("ignores a base_model that is not a model id", async () => {
    const hub = withBase({}, "../../etc");
    const check = await checkHubModel(onnx, "embedding", { fetch: hub.fetch });
    assert.equal(check.suggestionsFrom, "default");
    assert.ok(!hub.urls.some((url) => url.includes("etc")));
  });
});

describe("checkHubModel: rerank", () => {
  const rerankInfo = (extra: Sibling[] = []) => info([...base, q8, ...extra], { pipeline_tag: "text-classification" });

  it("refuses a model with more than one output (id2label with 2 labels)", async () => {
    const hub = fakeHub("acme/r", rerankInfo(), { "config.json": { architectures: ["BertForSequenceClassification"], id2label: { "0": "LABEL_0", "1": "LABEL_1" } } });
    await notSupported(checkHubModel("acme/r", "rerank", { fetch: hub.fetch }), /2 outputs/);
  });

  it("refuses num_labels other than 1", async () => {
    const hub = fakeHub("acme/r", rerankInfo(), { "config.json": { architectures: ["BertForSequenceClassification"], num_labels: 3 } });
    await notSupported(checkHubModel("acme/r", "rerank", { fetch: hub.fetch }), /3 outputs/);
  });

  it("accepts num_labels 1 and a single id2label entry", async () => {
    for (const config of [{ num_labels: 1 }, { id2label: { "0": "LABEL_0" } }]) {
      const hub = fakeHub("acme/r", rerankInfo(), { "config.json": { architectures: ["BertForSequenceClassification"], ...config } });
      const check = await checkHubModel("acme/r", "rerank", { fetch: hub.fetch });
      assert.equal(check.kind, "rerank");
      assert.equal(check.pooling, null);
      assert.equal(check.suggestionsFrom, null);
      assert.deepEqual(check.warnings, []);
    }
  });

  it("caps maxLength at 512 and uses a smaller model_max_length", async () => {
    const files = (max: unknown) => ({
      "config.json": { architectures: ["BertForSequenceClassification"], num_labels: 1 },
      "tokenizer_config.json": { model_max_length: max },
    });
    const tokenizerConfig: Sibling = { rfilename: "tokenizer_config.json", size: 10 };
    const big = await checkHubModel("acme/r", "rerank", { fetch: fakeHub("acme/r", rerankInfo([tokenizerConfig]), files(8192)).fetch });
    assert.equal(big.maxLength, 512);
    const small = await checkHubModel("acme/r", "rerank", { fetch: fakeHub("acme/r", rerankInfo([tokenizerConfig]), files(256)).fetch });
    assert.equal(small.maxLength, 256);
    // The "unlimited" marker some tokenizers use is a huge number: still capped.
    const unlimited = await checkHubModel("acme/r", "rerank", { fetch: fakeHub("acme/r", rerankInfo([tokenizerConfig]), files(1e30)).fetch });
    assert.equal(unlimited.maxLength, 512);
    const missing = await checkHubModel("acme/r", "rerank", { fetch: fakeHub("acme/r", rerankInfo(), files(undefined)).fetch });
    assert.equal(missing.maxLength, 512);
  });

  it("warns when the architecture is not a sequence classifier", async () => {
    const hub = fakeHub("acme/r", rerankInfo(), { "config.json": { architectures: ["BertModel"], num_labels: 1 } });
    const check = await checkHubModel("acme/r", "rerank", { fetch: hub.fetch });
    assert.ok(check.warnings.some((warning) => /sequence-classification/.test(warning)));
  });

  it("warns (does not refuse) when the config cannot be read", async () => {
    const check = await checkHubModel("acme/r", "rerank", { fetch: fakeHub("acme/r", rerankInfo()).fetch });
    assert.ok(check.warnings.some((warning) => /sequence-classification/.test(warning)));
  });
});
