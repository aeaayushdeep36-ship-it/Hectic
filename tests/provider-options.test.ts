import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ANALYSIS_PROVIDER,
  DEFAULT_RECOMPUTE_PROVIDER,
  MODEL_BY_PROVIDER,
  PROVIDER_OPTIONS,
  allowedProviderIds,
  isProviderId,
  parseProviderSelection,
} from "../lib/provider-options";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("provider options", () => {
  it("exposes one catalog for UI labels and server defaults", () => {
    expect(PROVIDER_OPTIONS.map((option) => option.id)).toEqual(["mock", "openrouter", "gemini", "groq", "ollama"]);
    expect(MODEL_BY_PROVIDER.openrouter).toBe("google/gemma-4-31b-it:free");
    expect(MODEL_BY_PROVIDER.gemini).toBe("gemini-flash-lite-latest");
    expect(MODEL_BY_PROVIDER.groq).toBe("qwen/qwen3.8-27b");
    expect(DEFAULT_ANALYSIS_PROVIDER).toBe("mock");
    expect(DEFAULT_RECOMPUTE_PROVIDER).toBe("mock");
  });

  it("accepts an empty body and falls back to the offline mock", () => {
    vi.stubEnv("HECTIC_ALLOW_LIVE_PROVIDERS", "");
    expect(parseProviderSelection({})).toEqual({ providerId: "mock", modelId: "mock-v1" });
  });

  it("refuses a live provider the owner has not opted into", () => {
    vi.stubEnv("HECTIC_ALLOW_LIVE_PROVIDERS", "");
    expect(allowedProviderIds()).toEqual(["mock"]);
    expect(parseProviderSelection({ providerId: "openrouter" })).toBeNull();
  });

  it("refuses a live provider without a configured credential", () => {
    vi.stubEnv("HECTIC_ALLOW_LIVE_PROVIDERS", "1");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    expect(parseProviderSelection({ providerId: "openrouter" })).toBeNull();
  });

  it("accepts an opted-in, configured provider and derives the model from the catalog", () => {
    vi.stubEnv("HECTIC_ALLOW_LIVE_PROVIDERS", "1");
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    expect(parseProviderSelection({ providerId: "openrouter" })).toEqual({
      providerId: "openrouter",
      modelId: "google/gemma-4-31b-it:free",
    });
    // The model that is billed is the server's, never the caller's.
    expect(
      parseProviderSelection({ providerId: "openrouter", modelId: "google/gemma-4-26b-a4b-it:free" }),
    ).toEqual({ providerId: "openrouter", modelId: "google/gemma-4-31b-it:free" });
  });

  it("rejects unknown providers and unsafe model ids", () => {
    vi.stubEnv("HECTIC_ALLOW_LIVE_PROVIDERS", "");
    expect(isProviderId("made-up")).toBe(false);
    expect(parseProviderSelection({ providerId: "made-up" })).toBeNull();
    expect(parseProviderSelection({ modelId: "bad model\ninjection" })).toBeNull();
    // A fallback the server will not spend falls back to the mock.
    expect(parseProviderSelection(null, "ollama")).toEqual({ providerId: "mock", modelId: "mock-v1" });
  });
});
