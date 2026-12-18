import { assert, describe, it } from "@effect/vitest";

import { piModelCapabilities } from "./modelCapabilities.ts";

const thinkingOptions = (model: unknown) => {
  const descriptor = piModelCapabilities(model, "high").optionDescriptors?.find(
    (option) => option.id === "thinking",
  );
  return descriptor !== undefined && "options" in descriptor
    ? descriptor.options.map((option) => option.id)
    : [];
};

describe("piModelCapabilities", () => {
  it("derives thinking levels from an OMP model's advertised efforts", () => {
    // OMP 19.4 serializes `thinking: { mode, efforts }` in get_available_models.
    const model = {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      reasoning: true,
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "high",
      },
    };
    assert.deepEqual(thinkingOptions(model), ["off", "low", "medium", "high", "xhigh", "max"]);
  });

  it("keeps Pi's thinkingLevelMap as the fallback when no efforts are advertised", () => {
    const model = {
      provider: "anthropic",
      id: "claude-sonnet-4",
      reasoning: true,
      thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high" },
    };
    assert.deepEqual(thinkingOptions(model), ["off", "low", "medium", "high"]);
  });

  it("keeps the standard ladder for a reasoning model that advertises neither", () => {
    const model = { provider: "demo", id: "demo", reasoning: true };
    assert.deepEqual(thinkingOptions(model), ["off", "minimal", "low", "medium", "high"]);
  });

  it("offers no thinking levels when the model does not reason", () => {
    const model = {
      provider: "demo",
      id: "demo",
      reasoning: false,
      thinking: { mode: "effort", efforts: ["low", "high"] },
    };
    assert.deepEqual(thinkingOptions(model), []);
  });

  it("ignores malformed efforts and falls back to the thinkingLevelMap", () => {
    const model = {
      provider: "demo",
      id: "demo",
      reasoning: true,
      thinking: { mode: "effort", efforts: "high" },
      thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high" },
    };
    assert.deepEqual(thinkingOptions(model), ["off", "low", "medium", "high"]);
  });
});
