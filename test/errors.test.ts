import { describe, expect, it } from "bun:test";
import { asInferenceError, InferencePluginError } from "../src/errors.js";

describe("inference error mapping", () => {
  it("preserves structured provider errors", () => {
    const error = new InferencePluginError("rate_limit", "Try again shortly.", true, "quota");

    expect(asInferenceError(error)).toEqual({
      code: "rate_limit",
      message: "Try again shortly.",
      retryable: true,
      providerCode: "quota",
    });
  });

  it("accepts known SDK-shaped errors and uses a safe fallback for unknown values", () => {
    expect(asInferenceError({ code: "context_overflow", message: "Too much context", retryable: false })).toEqual({
      code: "context_overflow",
      message: "Too much context",
      retryable: false,
    });
    expect(asInferenceError("unexpected", "provider_unavailable")).toEqual({
      code: "provider_unavailable",
      message: "Inference provider request failed.",
      retryable: true,
    });
  });
});
