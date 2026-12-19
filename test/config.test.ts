import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigRecord, PluginContext } from "@windline/sdk";
import plugin from "../src/index.js";
import {
  configRequiresWindlineToolsOnly,
  effectiveHandoffTokenCap,
  effectiveInteractionTimeoutMs,
  effectiveSessionCacheTtlDays,
} from "../src/config.js";
import type { CodexConfig } from "../src/config.js";

const roots: string[] = [];

afterEach(async () => {
  await plugin.unload?.();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function contextWithConfig(initial: ConfigRecord) {
  let values = initial;
  const listeners = new Set<(next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>();
  const context = {
    name: "windline-codex",
    dataDir: "",
    config: {
      get: () => values,
      onChange(listener: (next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onInvalidate: () => () => undefined,
      invalidate() {},
    },
    permissions: { check: () => ({ allowed: true }) },
    tokens: {},
    scopes: { providers: () => [], call: async () => undefined, as: () => undefined },
    log() {},
    scope() { return {}; },
    async emit(_ref: string, _event: string, data: unknown, run?: (envelope: unknown) => unknown) {
      const result = run ? await run({ data }) : undefined;
      return { cancelled: false, cancels: [], result, errors: [] };
    },
  } as unknown as PluginContext;

  return {
    context,
    async commit(next: ConfigRecord) {
      const previous = values;
      values = next;
      await Promise.all([...listeners].map(listener => listener(next, previous)));
    },
  };
}

function callableScope<T extends object>(scope: object): T {
  return Object.fromEntries(Object.keys(scope).map(name => [name, Object.getOwnPropertyDescriptor(scope, name)?.value])) as T;
}

it("declares only additive user controls as editable and keeps credentials and operator policy private", async () => {
  const manifest = JSON.parse(await Bun.file(join(import.meta.dir, "../windline.json")).text()) as {
    provides: string[];
    permissions: string[];
    config: { properties: Record<string, Record<string, any>> };
  };
  expect(manifest.provides).toEqual(["inference@1"]);
  expect(manifest.permissions).toContain("config.plugins.windline-codex.read");
  expect(manifest.permissions).toContain("config.plugins.windline-codex.write");
  expect(manifest.permissions.some(permission => permission.startsWith("settings."))).toBe(false);

  const editable = Object.entries(manifest.config.properties)
    .filter(([, property]) => property["x-windline"]?.editable === true)
    .map(([name]) => name)
    .sort();
  expect(editable).toEqual([
    "pauseNewRuns",
    "userDisableCodexTools",
    "userDisabledTools",
    "userHandoffTokenCap",
    "userInteractionTimeoutMs",
    "userSessionCacheTtlDays",
  ]);
  for (const key of editable) expect(manifest.config.properties[key]?.["x-windline"]?.live).toBe(true);
  for (const key of ["apiKey", "apiKeyEnv", "apiKeySecret"]) {
    expect(manifest.config.properties[key]?.writeOnly).toBe(true);
    expect(manifest.config.properties[key]?.["x-windline"]?.editable).not.toBe(true);
  }
  for (const key of ["allowNativeTools", "disableCodexTools", "disabledTools", "nativeSandbox", "codexPath"]) {
    expect(manifest.config.properties[key]?.["x-windline"]?.editable).not.toBe(true);
  }
});

it("validates user values against operator limits without exposing credential values", async () => {
  const validate = plugin.config?.validate;
  if (!validate) throw new Error("Codex config validator is missing.");
  await expect(Promise.resolve().then(() => validate({ interactionTimeoutMs: 4_000, userInteractionTimeoutMs: 4_001 }))).rejects.toThrow("operator configured limit");
  await expect(Promise.resolve().then(() => validate({ sessionCacheTtlDays: 7, userSessionCacheTtlDays: 8 }))).rejects.toThrow("operator configured limit");
  await expect(Promise.resolve().then(() => validate({ handoffTokenCap: 24_000, userHandoffTokenCap: 24_001 }))).rejects.toThrow("operator configured limit");
  await expect(Promise.resolve().then(() => validate({ userDisabledTools: ["exec_command"] }))).rejects.toThrow("userDisabledTools");

  const details = await plugin.config?.describe?.({
    values: { apiKey: "fixture-sensitive-value", apiKeySecret: "secret:fixture-id" },
    userId: "fixture-user",
  });
  expect(JSON.stringify(details)).not.toContain("fixture-sensitive-value");
  expect(JSON.stringify(details)).not.toContain("secret:fixture-id");
});

it("applies live preferences while preserving operator native-tool restrictions", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-config-"));
  roots.push(root);
  const codexPath = join(root, "fixture-cli");
  await writeFile(codexPath, "#!/bin/sh\necho 'codex-cli 0.0.0'\n", { mode: 0o700 });
  const fixture = contextWithConfig({
    codexPath,
    allowNativeTools: true,
    disabledTools: ["shell"],
    handoffTokenCap: 24_000,
    interactionTimeoutMs: 4_000,
    sessionCacheTtlDays: 7,
  });
  Object.assign(fixture.context, { dataDir: join(root, "data") });
  await plugin.init(fixture.context);
  const configDetails = await plugin.config?.describe?.({ values: {}, userId: "config-test-user" });
  expect(configDetails?.options?.["codex-native-tool-groups"]?.find(option => option.value === "shell")).toMatchObject({ disabled: true });
  expect(configDetails?.options?.["codex-native-tool-groups"]?.find(option => option.value === "subagents")).toMatchObject({ value: "subagents" });
  expect(configDetails?.options?.["codex-native-tool-groups"]?.find(option => option.value === "subagents")?.disabled).not.toBe(true);
  const inference = callableScope<{
    getCapabilities(call: { caller: string }): Promise<{ runBlockedReason?: string; unmediatedNativeTools?: Array<{ name: string; enabledByDefault: boolean }> }>;
  }>(plugin.scopes?.["inference@1"] ?? {});
  const call = { caller: "config-test" };
  const capability = (await inference.getCapabilities(call));
  expect(capability.unmediatedNativeTools?.find(tool => tool.name === "exec_command")?.enabledByDefault).toBe(false);
  expect(capability.unmediatedNativeTools?.find(tool => tool.name === "spawn_agent")?.enabledByDefault).toBe(true);

  const next = {
    codexPath,
    allowNativeTools: true,
    disabledTools: ["shell"],
    handoffTokenCap: 24_000,
    interactionTimeoutMs: 4_000,
    sessionCacheTtlDays: 7,
    userDisabledTools: ["subagents"],
    userHandoffTokenCap: 12_288,
    userInteractionTimeoutMs: 2_500,
    userSessionCacheTtlDays: 3,
  } satisfies ConfigRecord;
  await fixture.commit(next);
  const updated = await inference.getCapabilities(call);
  expect(updated.unmediatedNativeTools?.find(tool => tool.name === "exec_command")?.enabledByDefault).toBe(false);
  expect(updated.unmediatedNativeTools?.find(tool => tool.name === "spawn_agent")?.enabledByDefault).toBe(false);

  await fixture.commit({ ...next, userDisabledTools: [] });
  const restored = await inference.getCapabilities(call);
  expect(restored.unmediatedNativeTools?.find(tool => tool.name === "spawn_agent")?.enabledByDefault).toBe(true);
  expect(restored.unmediatedNativeTools?.find(tool => tool.name === "exec_command")?.enabledByDefault).toBe(false);

  await fixture.commit({ ...next, userDisabledTools: [], pauseNewRuns: true });
  expect((await inference.getCapabilities(call)).runBlockedReason).toContain("paused");
  await fixture.commit({ ...next, userDisabledTools: [], pauseNewRuns: false });
  expect((await inference.getCapabilities(call)).runBlockedReason).toBeUndefined();
});

it("uses plugin-owned defaults while keeping explicit operator limits as caps", () => {
  expect(configRequiresWindlineToolsOnly({ disableCodexTools: true, userDisableCodexTools: false })).toBe(true);
  expect(configRequiresWindlineToolsOnly({ disableCodexTools: false, userDisableCodexTools: true })).toBe(true);
  expect(configRequiresWindlineToolsOnly({ disableCodexTools: false, userDisableCodexTools: false })).toBe(false);
  expect(effectiveHandoffTokenCap({})).toBe(16_000);
  expect(effectiveHandoffTokenCap({ userHandoffTokenCap: 8_192 })).toBe(8_192);
  expect(effectiveHandoffTokenCap({ handoffTokenCap: 24_000, userHandoffTokenCap: 12_288 })).toBe(12_288);
  expect(effectiveHandoffTokenCap({ handoffTokenCap: 8_192, userHandoffTokenCap: 12_288 })).toBe(8_192);
  expect(effectiveInteractionTimeoutMs({})).toBe(60_000);
  expect(effectiveInteractionTimeoutMs({ interactionTimeoutMs: 4_000, userInteractionTimeoutMs: 2_500 })).toBe(2_500);
  expect(effectiveSessionCacheTtlDays({})).toBe(30);
  expect(effectiveSessionCacheTtlDays({ sessionCacheTtlDays: 7, userSessionCacheTtlDays: 3 })).toBe(3);
  const explicit: CodexConfig = { sessionCacheTtlDays: 7, userSessionCacheTtlDays: 10 };
  expect(effectiveSessionCacheTtlDays(explicit)).toBe(7);
});
