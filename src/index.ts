import type {
  ConfigDetails,
  ConfigRecord,
  InferenceScopeProvider,
  PluginContext,
  PluginDefinition,
  PluginRunInvocation,
} from "@windline/sdk";
import { InferencePluginError } from "./errors.js";
import { WindlineCodex } from "./codex.js";
import { codexCliDoc, resolveCodexCliArgs, runCodexCli, showCodexLoginPrompt } from "./cli.js";
import { runSetup } from "./setup.js";
import { groups, toolLabels } from "./native.js";
import { needsNewCodexServer, parseCodexConfig, validateCodexConfig } from "./config.js";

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

const methodNames = ["getCapabilities", "listModels", "run", "compact"] as const satisfies ReadonlyArray<keyof InferenceScopeProvider>;
let codex: WindlineCodex | undefined;
let unsubscribeConfig: (() => void) | undefined;
let configChanges: Promise<void> = Promise.resolve();
let stopping = false;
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

const scopeDescriptors = new Map<string, PropertyDescriptor>(
  methodNames.map((method) => [
    method,
    {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => withCodex(async (runtime) => {
        const implementation = runtime.scope()[method] as (...values: unknown[]) => unknown;
        return implementation(...args);
      }),
    },
  ]),
);

const inferenceScope = new Proxy(Object.create(null) as InferenceScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    return typeof property === "string" ? scopeDescriptors.get(property) : undefined;
  },
});

async function applyConfigChange(nextValues: ConfigRecord, previousValues: ConfigRecord): Promise<void> {
  if (stopping || !codex) return;
  const nextConfig = parseCodexConfig(nextValues);
  const previousConfig = parseCodexConfig(previousValues);
  const previousRuntime = codex;
  if (!needsNewCodexServer(previousConfig, nextConfig)) {
    previousRuntime.applyLiveConfig(nextConfig);
    return;
  }

  const nextRuntime = await previousRuntime.prepareConfig(nextConfig);
  if (stopping || codex !== previousRuntime) {
    await nextRuntime.close();
    return;
  }
  codex = nextRuntime;
  if (!activeCalls.has(previousRuntime)) await previousRuntime.close();
}

function queueConfigChange(context: PluginContext, next: ConfigRecord, previous: ConfigRecord): Promise<void> {
  const update = configChanges.then(() => applyConfigChange(next, previous));
  configChanges = update.catch(() => {
    try { context.log("Could not apply the committed Codex configuration. Restart Windline to retry."); } catch { /* Logging must not interrupt Core. */ }
  });
  return configChanges;
}

function describeConfig(): ConfigDetails {
  return {
    options: {
      "codex-native-tool-groups": groups.map(group => {
        const disabled = codex ? !codex.canUserDisableNativeGroup(group) : false;
        return {
          value: group,
          label: toolLabels[group],
          description: disabled
            ? "This group is controlled by operator configuration."
            : "Adds a restriction for new requests that use native Codex tools.",
          ...(disabled ? { disabled: true } : {}),
        };
      }),
    },
    displays: codex?.configDisplays() ?? [{ title: "Codex tool access", text: "Runtime status is not available yet.", tone: "neutral" }],
  };
}

const plugin: PluginDefinition = {
  config: {
    validate: validateCodexConfig,
    describe: () => describeConfig(),
  },
  scopes: { "inference@1": inferenceScope },
  editableFields: inferenceEditableFields,
  eventSchemas: inferenceEventSchemas,
  async init(context: PluginContext): Promise<void> {
    stopping = false;
    const config = parseCodexConfig(context.config.get());
    codex = await WindlineCodex.open(context, config);
    unsubscribeConfig = context.config.onChange((next, previous) => queueConfigChange(context, next, previous));
  },
  async unload(): Promise<void> {
    stopping = true;
    unsubscribeConfig?.();
    unsubscribeConfig = undefined;
    await configChanges;
    const runtimes = new Set(activeCalls.keys());
    if (codex) runtimes.add(codex);
    codex = undefined;
    await Promise.all([...runtimes].map(runtime => runtime.close()));
  },
  async run(invocation: PluginRunInvocation): Promise<number> {
    if (!codex) {
      console.error("windline-codex has not finished initializing.");
      return 1;
    }
    const { args, cli } = invocation;
    let selectedArgs: readonly string[] | undefined;
    try { selectedArgs = await resolveCodexCliArgs(args, cli); }
    catch (error) { return cli?.printError(error) ?? 1; }
    if (!selectedArgs) return 0;
    const command = selectedArgs;
    return withCodex(runtime => {
      const setup = (params: readonly string[]) => runSetup(invocation, params, codexCliDoc, {
        signedIn: () => runtime.login.use(async () => (await runtime.cliStatus()).signedIn, "status"),
        async login(deviceCode) {
          await runtime.login.use(async () => {
            await runtime.cliLogin(deviceCode, prompt => showCodexLoginPrompt(cli, deviceCode, prompt));
            return 0;
          }, "login");
        },
      });
      return runtime.login.cli(command, () => runCodexCli(runtime, command, cli, setup));
    });
  },
};

export default plugin;
