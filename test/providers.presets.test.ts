import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SERVICE_PRESETS, servicePresetsFor } from "../src/providers/presets.js";

describe("service presets", () => {
  it("are the built-in list when the installer set up no Ollama", () => {
    assert.equal(servicePresetsFor(null), SERVICE_PRESETS);
    assert.equal(SERVICE_PRESETS.find((preset) => preset.id === "ollama")?.baseUrl, "http://host.docker.internal:11434/v1");
  });

  it("point the Ollama preset at the installer's Ollama (RAG_OLLAMA_URL)", () => {
    const presets = servicePresetsFor("http://ollama:11434/v1");
    assert.deepEqual(presets.map((preset) => preset.id), SERVICE_PRESETS.map((preset) => preset.id), "same presets, same order");
    const ollama = presets.find((preset) => preset.id === "ollama");
    assert.equal(ollama?.baseUrl, "http://ollama:11434/v1");
    assert.equal(ollama?.label, "Ollama (set up by the installer)");
    assert.deepEqual(ollama?.kinds, ["embedding", "chat"]);
    assert.deepEqual(presets.filter((preset) => preset.id !== "ollama"), SERVICE_PRESETS.filter((preset) => preset.id !== "ollama"));
  });
});
