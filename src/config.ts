import type { ConfigRecord, ConfigValue } from "@windline/sdk";
import { disabledToolGroups, groups } from "./native.js";

export type CodexConfig = {
  codexPath?: string;
  modelProvider?: string;
  apiKey?: string;
  apiKeySecret?: string;
  apiKeyEnv?: string;
  sessionCacheTtlDays?: number;
  handoffTokenCap?: number;
  interactionTimeoutMs?: number;
  nativeSandbox?: "read-only" | "workspace-write";
  allowNativeTools?: boolean;
  disableCodexTools?: boolean;
  disabledTools?: readonly string[];
  userSessionCacheTtlDays?: number;
  userHandoffTokenCap?: number;
  userInteractionTimeoutMs?: number;
  userDisableCodexTools?: boolean;
  userDisabledTools?: readonly string[];
  pauseNewRuns?: boolean;
};

const CONFIG_FIELDS = new Set([
  "codexPath",
  "modelProvider",
  "apiKey",
  "apiKeySecret",
  "apiKeyEnv",
  "sessionCacheTtlDays",
  "handoffTokenCap",
  "interactionTimeoutMs",
  "nativeSandbox",
  "allowNativeTools",
  "disableCodexTools",
  "disabledTools",
  "userSessionCacheTtlDays",
  "userHandoffTokenCap",
  "userInteractionTimeoutMs",
  "userDisableCodexTools",
  "userDisabledTools",
  "pauseNewRuns",
]);

function fail(field: string): never {
  throw new Error(`Invalid Codex configuration field: ${field}.`);
}

function optionalString(values: ConfigRecord, field: string): string | undefined {
  const value = values[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) return fail(field);
  return value;
}

function optionalBoolean(values: ConfigRecord, field: string): boolean | undefined {
  const value = values[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") return fail(field);
  return value;
}

function optionalInteger(values: ConfigRecord, field: string, minimum: number, maximum: number): number | undefined {
  const value = values[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) return fail(field);
  return value;
}

function optionalStringArray(values: ConfigRecord, field: string): readonly string[] | undefined {
  const value = values[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return fail(field);
  return value as readonly string[];
}

function optionalConfigValue(values: ConfigRecord, field: string): ConfigValue | undefined {
  return values[field];
}

export function parseCodexConfig(values: ConfigRecord): CodexConfig {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new Error("Invalid Codex configuration.");
  }
  for (const field of Object.keys(values)) {
    if (!CONFIG_FIELDS.has(field)) return fail(field);
  }

  const nativeSandboxValue = optionalConfigValue(values, "nativeSandbox");
  if (nativeSandboxValue !== undefined && nativeSandboxValue !== "read-only" && nativeSandboxValue !== "workspace-write") {
    return fail("nativeSandbox");
  }

  const disabledTools = optionalStringArray(values, "disabledTools");
  const userDisabledTools = optionalStringArray(values, "userDisabledTools");
  try {
    if (disabledTools) disabledToolGroups(disabledTools);
    if (userDisabledTools) groupsFor(userDisabledTools);
  } catch {
    return fail(disabledTools && userDisabledTools ? "disabledTools or userDisabledTools" : disabledTools ? "disabledTools" : "userDisabledTools");
  }

  const codexPath = optionalString(values, "codexPath");
  const modelProvider = optionalString(values, "modelProvider");
  const apiKey = optionalString(values, "apiKey");
  const apiKeySecret = optionalString(values, "apiKeySecret");
  const apiKeyEnv = optionalString(values, "apiKeyEnv");
  const sessionCacheTtlDays = optionalInteger(values, "sessionCacheTtlDays", 1, 365);
  const handoffTokenCap = optionalInteger(values, "handoffTokenCap", 1_024, 64_000);
  const interactionTimeoutMs = optionalInteger(values, "interactionTimeoutMs", 100, 600_000);
  const allowNativeTools = optionalBoolean(values, "allowNativeTools");
  const disableCodexTools = optionalBoolean(values, "disableCodexTools");
  const userSessionCacheTtlDays = optionalInteger(values, "userSessionCacheTtlDays", 1, 365);
  const userHandoffTokenCap = optionalInteger(values, "userHandoffTokenCap", 1_024, 64_000);
  const userInteractionTimeoutMs = optionalInteger(values, "userInteractionTimeoutMs", 100, 600_000);
  const userDisableCodexTools = optionalBoolean(values, "userDisableCodexTools");
  const pauseNewRuns = optionalBoolean(values, "pauseNewRuns");

  return {
    ...(codexPath === undefined ? {} : { codexPath }),
    ...(modelProvider === undefined ? {} : { modelProvider }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeySecret === undefined ? {} : { apiKeySecret }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(sessionCacheTtlDays === undefined ? {} : { sessionCacheTtlDays }),
    ...(handoffTokenCap === undefined ? {} : { handoffTokenCap }),
    ...(interactionTimeoutMs === undefined ? {} : { interactionTimeoutMs }),
    ...(nativeSandboxValue === undefined ? {} : { nativeSandbox: nativeSandboxValue }),
    ...(allowNativeTools === undefined ? {} : { allowNativeTools }),
    ...(disableCodexTools === undefined ? {} : { disableCodexTools }),
    ...(disabledTools === undefined ? {} : { disabledTools }),
    ...(userSessionCacheTtlDays === undefined ? {} : { userSessionCacheTtlDays }),
    ...(userHandoffTokenCap === undefined ? {} : { userHandoffTokenCap }),
    ...(userInteractionTimeoutMs === undefined ? {} : { userInteractionTimeoutMs }),
    ...(userDisableCodexTools === undefined ? {} : { userDisableCodexTools }),
    ...(userDisabledTools === undefined ? {} : { userDisabledTools }),
    ...(pauseNewRuns === undefined ? {} : { pauseNewRuns }),
  };
}

function groupsFor(names: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const name of names) {
    const group = groups.find((candidate) => candidate === name);
    if (!group) throw new Error("Unsupported tool group.");
    result.add(group);
  }
  return result;
}

/** Validate values that must remain within a limit set by the operator. */
export function validateCodexConfig(values: ConfigRecord): void {
  const config = parseCodexConfig(values);
  if (config.interactionTimeoutMs !== undefined && config.userInteractionTimeoutMs !== undefined &&
      config.userInteractionTimeoutMs > config.interactionTimeoutMs) {
    throw new Error("The app-server request timeout cannot exceed the operator configured limit.");
  }
  if (config.sessionCacheTtlDays !== undefined && config.userSessionCacheTtlDays !== undefined &&
      config.userSessionCacheTtlDays > config.sessionCacheTtlDays) {
    throw new Error("The session cache lifetime cannot exceed the operator configured limit.");
  }
  if (config.handoffTokenCap !== undefined && config.userHandoffTokenCap !== undefined &&
      config.userHandoffTokenCap > config.handoffTokenCap) {
    throw new Error("The handoff token cap cannot exceed the operator configured limit.");
  }
}

export function effectiveSessionCacheTtlDays(config: CodexConfig): number {
  return cappedValue(config.userSessionCacheTtlDays, config.sessionCacheTtlDays, 30);
}

export function effectiveHandoffTokenCap(config: CodexConfig): number {
  return cappedValue(config.userHandoffTokenCap, config.handoffTokenCap, 16_000);
}

export function effectiveInteractionTimeoutMs(config: CodexConfig): number {
  return cappedValue(config.userInteractionTimeoutMs, config.interactionTimeoutMs, 60_000);
}

export function configRequiresWindlineToolsOnly(config: CodexConfig): boolean {
  return config.disableCodexTools === true || config.userDisableCodexTools === true;
}

function cappedValue(userValue: number | undefined, operatorLimit: number | undefined, fallback: number): number {
  const requested = userValue ?? operatorLimit ?? fallback;
  return operatorLimit === undefined ? requested : Math.min(requested, operatorLimit);
}

const SERVER_CONFIG_FIELDS = [
  "userDisableCodexTools",
  "userDisabledTools",
  "userSessionCacheTtlDays",
  "userInteractionTimeoutMs",
] as const;

export function needsNewCodexServer(previous: CodexConfig, next: CodexConfig): boolean {
  return SERVER_CONFIG_FIELDS.some((field) => JSON.stringify(previous[field] ?? null) !== JSON.stringify(next[field] ?? null));
}

