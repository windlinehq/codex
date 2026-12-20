import type { InferenceError, InferenceErrorCode } from "@windline/sdk";

export class InferencePluginError extends Error {
  readonly inferenceError: InferenceError;

  constructor(code: InferenceErrorCode, message: string, retryable = false, providerCode?: string) {
    super(message);
    this.name = "InferencePluginError";
    this.inferenceError = {
      code,
      message,
      retryable,
      ...(providerCode ? { providerCode } : {}),
    };
  }
}

const KNOWN_ERROR_CODES = new Set<InferenceErrorCode>([
  "context_overflow", "rate_limit", "auth", "permission_denied", "model_not_found",
  "invalid_request", "cancelled", "provider_unavailable", "provider_error",
]);

export function asInferenceError(error: unknown, fallback: InferenceErrorCode = "provider_error"): InferenceError {
  if (error instanceof InferencePluginError) return error.inferenceError;
  const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown; retryAfterMs?: unknown } | null;
  if (candidate && typeof candidate === "object" && typeof candidate.code === "string" && KNOWN_ERROR_CODES.has(candidate.code as InferenceErrorCode)) {
    return {
      code: candidate.code as InferenceErrorCode,
      message: typeof candidate.message === "string" ? candidate.message : "Inference provider request failed.",
      retryable: candidate.retryable === true,
      ...(typeof candidate.retryAfterMs === "number" ? { retryAfterMs: candidate.retryAfterMs } : {}),
    };
  }
  return {
    code: fallback,
    message: error instanceof Error ? error.message : "Inference provider request failed.",
    retryable: fallback === "provider_unavailable",
  };
}

export function throwInference(code: InferenceErrorCode, message: string, retryable = false): never {
  throw new InferencePluginError(code, message, retryable);
}
