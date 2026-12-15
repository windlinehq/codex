import type { PluginContext, PluginRunInvocation } from "@windline/sdk";
import type { InferenceScopeProvider } from "@windline/sdk";
import { WindlineCodex } from "./codex.js";
import { runCodexCli } from "./cli.js";

const editableFields = {
  "inference@1:RunStart": ["/model", "/effort", "/fast", "/maxOutputTokens"],
  "inference@1:Compaction": [],
} as const;

const eventSchemas = {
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

const inferenceScope = new Proxy(Object.create(null) as InferenceScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !methodNames.includes(property as typeof methodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!codex) throw new Error("windline-codex has not finished initializing.");
        const implementation = codex.scope()[property as keyof InferenceScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

export default {
  scopes: { "inference@1": inferenceScope },
  editableFields,
  eventSchemas,
  async init(context: PluginContext): Promise<void> {
    codex = await WindlineCodex.open(context);
  },
  async unload(): Promise<void> {
    await codex?.close();
    codex = undefined;
  },
  async run({ args }: PluginRunInvocation): Promise<number> {
    if (!codex) {
      console.error("windline-codex has not finished initializing.");
      return 1;
    }
    return runCodexCli(codex, args);
  },
};
