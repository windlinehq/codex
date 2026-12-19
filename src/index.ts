import {
  createSettingsProvider,
  SETTINGS_EDITABLE_FIELDS,
  SETTINGS_EVENT_SCHEMAS,
  type InferenceScopeProvider,
  type PluginContext,
  type PluginRunInvocation,
  type SettingsItem,
  type SettingsPatch,
  type SettingsScopeProvider,
} from "@windline/sdk";
import { InferencePluginError } from "./errors.js";
import { WindlineCodex } from "./codex.js";
import { runCodexCli } from "./cli.js";
import { groups, toolLabels } from "./native.js";
import { RuntimeSettingsStore } from "./settings-store.js";

const inferenceEditableFields = {
  "inference@1:RunStart": ["/model", "/effort", "/fast", "/maxOutputTokens"],
  "inference@1:Compaction": [],
} as const;

const inferenceEventSchemas = {
  "inference@1:RunStart": {
    type: "object",
    properties: {
      provider: { type: "string", const: "windline-codex" },
      runId: { type: "string" },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string" },
      model: { type: "string", minLength: 1 },
      effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
      fast: { type: "boolean" },
      maxOutputTokens: { type: "integer", minimum: 1 },
      messageCount: { type: "integer", minimum: 0 },
      hasSystemPrompt: { type: "boolean" },
      hasTools: { type: "boolean" },
      hasOutputSchema: { type: "boolean" },
      allowNativeTools: { type: "boolean" },
    },
    required: ["provider", "caller", "model", "messageCount", "hasSystemPrompt", "hasTools", "hasOutputSchema", "allowNativeTools"],
    additionalProperties: false,
  },
  "inference@1:Compaction": {
    type: "object",
    properties: {
      owner: { const: "harness" },
      provider: { type: "string", const: "windline-codex" },
      runId: { type: "string" },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string" },
      coversThroughMessageId: { type: "string", minLength: 1 },
      tokensBefore: { type: "number", minimum: 0 },
      tokensAfter: { type: "number", minimum: 0 },
      usage: { type: "object" },
    },
    required: ["owner", "provider", "caller", "coversThroughMessageId"],
    additionalProperties: false,
  },
} as const;

const editableFields = { ...SETTINGS_EDITABLE_FIELDS, ...inferenceEditableFields } as const;
const eventSchemas = { ...SETTINGS_EVENT_SCHEMAS, ...inferenceEventSchemas } as const;

const methodNames = ["getCapabilities", "listModels", "run", "compact"] as const satisfies ReadonlyArray<keyof InferenceScopeProvider>;
let codex: WindlineCodex | undefined;
let settings: ReturnType<typeof createSettingsProvider> | undefined;
const activeCalls = new Map<WindlineCodex, number>();

async function withCodex<T>(operation: (runtime: WindlineCodex) => Promise<T>): Promise<T> {
  const runtime = codex;
  if (!runtime) throw new Error("windline-codex has not finished initializing.");
  activeCalls.set(runtime, (activeCalls.get(runtime) ?? 0) + 1);
  try {
    return await operation(runtime);
  } finally {
    const count = activeCalls.get(runtime)! - 1;
    if (count) activeCalls.set(runtime, count);
    else {
      activeCalls.delete(runtime);
      if (codex !== runtime) await runtime.close();
    }
  }
}

const inferenceScope = new Proxy(Object.create(null) as InferenceScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !methodNames.includes(property as typeof methodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => withCodex(async runtime => {
        const implementation = runtime.scope()[property as keyof InferenceScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      }),
    };
  },
});

const settingsMethodNames = ["open", "refresh", "change", "save", "discard", "action", "close"] as const satisfies ReadonlyArray<keyof SettingsScopeProvider>;
const settingsScope = new Proxy(Object.create(null) as SettingsScopeProvider, {
  ownKeys: () => [...settingsMethodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !settingsMethodNames.includes(property as typeof settingsMethodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!settings) throw new Error("windline-codex settings have not finished initializing.");
        const implementation = settings.scope[property as keyof SettingsScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

function settingsItems(): SettingsItem[] {
  const values = codex!.settingsValues();
  return [{ kind: "group", id: "runtime", label: "Runtime", items: [
    { kind: "input", id: "handoffTokenCap", label: "Handoff history token cap", description: "Maximum history tokens included in new runs. Clearing restores the startup config or the 16,000-token default.", type: "number", mode: "configured", min: 1_024, max: 64_000, step: 1, unit: "tokens", value: values.handoffTokenCap, default: values.handoffTokenCapDefault },
    { kind: "input", id: "enabled", label: "Accept new inference runs", description: "Disabling rejects new inference calls. Active runs and model discovery continue.", type: "boolean", mode: "live", value: values.enabled, default: true },
    { kind: "input", id: "disableCodexTools", label: "Disable Codex Tools", description: values.catalogError ?? "Use only Windline tools for new requests. Requires Codex CLI 0.178.0 and limits model selection to bundled models.", type: "boolean", mode: "live", value: values.disableCodexTools, default: values.disableCodexToolsDefault },
    { kind: "input", id: "interactionTimeoutMs", label: "App-server request timeout", type: "duration", mode: "configured",
      minMs: 100, maxMs: 600000, value: values.interactionTimeoutMs, default: values.interactionTimeoutDefault },
    { kind: "input", id: "sessionCacheTtlDays", label: "Session cache lifetime", type: "number", mode: "configured",
      min: 1, max: 365, step: 1, unit: "days", value: values.sessionCacheTtlDays, default: values.sessionCacheTtlDefault },
  ] }, {
    kind: "group", id: "nativeTools", label: "Native tools",
    items: groups.map(group => {
      const allowed = values.allowNativeTools && !values.configuredDisabledGroups.has(group);
      const reason = !allowed ? "Disabled by startup configuration."
        : values.disableCodexTools ? "Turn off Disable Codex Tools to use individual switches." : undefined;
      return {
        kind: "input", id: `native.${group}`, label: toolLabels[group], mode: "configured", type: "boolean",
        value: allowed && !values.disabledGroups.has(group), default: allowed,
        ...(reason ? { disabled: true, disabledReason: reason } : {}),
      };
    }),
  }];
}

function needsServer(patch: SettingsPatch) {
  return Object.keys(patch).some(key => key !== "enabled" && key !== "handoffTokenCap");
}

export default {
  scopes: { "inference@1": inferenceScope, "settings@1": settingsScope },
  editableFields,
  eventSchemas,
  async init(context: PluginContext): Promise<void> {
    const store = await RuntimeSettingsStore.open(context.dataDir);
    codex = await WindlineCodex.open(context, store.preview());
    let prepared: WindlineCodex | undefined;
    settings = createSettingsProvider(context, {
      title: "Codex",
      items: settingsItems,
      validate: async patch => {
        if (!needsServer(patch)) return [];
        prepared = undefined;
        try {
          prepared = await codex!.prepareSettings(store.preview(patch));
          return [];
        } catch (error) {
          return [{ inputId: Object.keys(patch)[0]!, message: error instanceof InferencePluginError ? error.message : "Could not prepare Codex settings." }];
        }
      },
      commit: async patch => {
        // The SDK serializes validation and commit. Servers start lazily, so
        // an abandoned or rejected change never starts a second process.
        if (!needsServer(patch)) {
          await store.apply(patch);
          codex!.applyRunDefaults(store.preview());
          return;
        }
        const previous = codex!;
        if (!prepared) throw new Error("Codex tool mode was not validated.");
        const next = prepared;
        prepared = undefined;
        await store.apply(patch);
        if (codex !== previous) throw new Error("Codex unloaded during the setting change.");
        codex = next;
        if (previous !== next && !activeCalls.has(previous)) await previous.close();
      },
    });
  },
  async unload(): Promise<void> {
    await settings?.dispose();
    settings = undefined;
    const runtimes = new Set(activeCalls.keys());
    if (codex) runtimes.add(codex);
    codex = undefined;
    await Promise.all([...runtimes].map(runtime => runtime.close()));
  },
  async run({ args }: PluginRunInvocation): Promise<number> {
    if (!codex) {
      console.error("windline-codex has not finished initializing.");
      return 1;
    }
    return withCodex(runtime => runtime.login.cli(args, () => runCodexCli(runtime, args)));
  },
};
