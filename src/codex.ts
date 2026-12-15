import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type {
  CallInfo,
  CompactionReport,
  ContextHandoff,
  HandoffEntry,
  InferenceCompactRequest,
  InferenceCompactOptions,
  InferenceCompactResult,
  InferenceError,
  InferenceRunEndSummary,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceScopeProvider,
  InferenceStreamEvent,
  InferenceToolResult,
  InferenceToolSpec,
  ModelInfo,
  ProviderCapabilities,
  ReasoningEffort,
  TokenUsage,
} from "@windline/sdk";
import type { PluginContext } from "@windline/sdk";
import { inferencePermissions } from "@windline/sdk";
import { SessionCache, canResume, missedHistory, type SessionRecord } from "./session.js";
import { historyItems, turnInput } from "./handoff.js";
import { asInferenceError, InferencePluginError } from "./errors.js";
import { CodexAppServer, type RpcMessage } from "./rpc.js";
import { nativeToolCapabilities, nativeToolResult } from "./native.js";

const PROVIDER = "windline-codex";
const DEFAULT_INTERACTION_TIMEOUT = 60_000;
const TURN_TIMEOUT = 10 * 60_000;
const EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const toolNamePattern = /^[a-zA-Z0-9_-]+$/;

type Config = {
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
};

type TurnState = {
  threadId: string;
  turnId?: string;
  done: Promise<{ turn: Record<string, unknown>; cancelled: boolean }>;
  complete(turn: Record<string, unknown>): void;
  cancel(): void;
  runId: string;
  req: InferenceRunRequest;
  opts: InferenceRunOptions;
  text: string;
  reasoning: string;
  reasoningItems: Set<string>;
  usage?: TokenUsage;
  contextWindow?: number;
  compactions: CompactionReport[];
  error?: unknown;
  failed?: boolean;
  accepted: boolean;
  settled: boolean;
  effortUsed?: ReasoningEffort;
  currentEntryBeforeTurn?: string;
};

type CompactState = {
  threadId: string;
  turnId?: string;
  sawCompaction: boolean;
  completed: boolean;
  error?: unknown;
  finish(): void;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function safeCallback(callback: InferenceRunOptions["onEvent"], event: InferenceStreamEvent): void {
  try { callback?.(event); } catch { /* A consumer callback must not break protocol settlement. */ }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!isObject(part)) return [];
    return typeof part.text === "string" ? [part.text] : [];
  }).join("");
}

function jsonSchemaValidator(schema: Record<string, unknown>): (value: unknown) => boolean {
  try {
    const ajv = new Ajv2020({ allErrors: false, strict: false, validateFormats: false });
    return ajv.compile(schema);
  } catch (error) {
    throw new InferencePluginError("invalid_request", `Invalid outputSchema: ${error instanceof Error ? error.message : "schema compilation failed"}.`);
  }
}

function effortFor(model: ModelInfo | undefined, requested?: ReasoningEffort): ReasoningEffort | undefined {
  if (!requested) return undefined;
  const supported = (model?.efforts ?? []).filter((effort) => EFFORTS.includes(effort)).sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  if (!supported.length) return requested;
  const index = EFFORTS.indexOf(requested);
  return supported.find((effort) => EFFORTS.indexOf(effort) >= index) ?? supported.at(-1);
}

function codexError(error: unknown): InferenceError {
  const base = asInferenceError(error);
  const info = base.providerCode?.toLowerCase() ?? "";
  if (info.includes("contextwindowexceeded")) return { ...base, code: "context_overflow", retryable: false };
  if (["ratelimitexceeded", "usagelimitexceeded", "serveroverloaded", "flexunavailable", "policycapacityunavailable"].some((part) => info.includes(part))) {
    return { ...base, code: "rate_limit", retryable: true };
  }
  if (info.includes("unauthorized")) return { ...base, code: "auth", retryable: false };
  if (info.includes("modelnotfound")) return { ...base, code: "model_not_found", retryable: false };
  if (info.includes("badrequest") || info.includes("activeturnnotsteerable")) return { ...base, code: "invalid_request", retryable: false };
  if (["inferencehookdenied", "cyberpolicy", "biopolicy", "misalignmentpolicyviolation", "toomanydenials"].some((part) => info.includes(part))) {
    return { ...base, code: "permission_denied", retryable: false };
  }
  if (["httpconnectionfailed", "responsestreamconnectionfailed", "responsestreamdisconnected", "responsetoomanyfailedattempts", "internalservererror"].some((part) => info.includes(part))) {
    return { ...base, code: "provider_error", retryable: true };
  }
  return base;
}

function canonToolSpecs(specs: InferenceToolSpec[]): InferenceToolSpec[] {
  return specs.map((spec) => {
    if (!toolNamePattern.test(spec.name)) throw new InferencePluginError("invalid_request", `Tool name is not supported by Codex: ${spec.name}.`);
    return { name: spec.name, description: spec.description, inputSchema: spec.inputSchema };
  });
}

function parseTurnFailure(turn: Record<string, unknown>): unknown {
  const error = turn.error;
  if (!isObject(error)) return new InferencePluginError("provider_error", "Codex turn failed.");
  const codeInfo = isObject(error.codexErrorInfo) ? JSON.stringify(error.codexErrorInfo) : String(error.codexErrorInfo ?? "other");
  const wrapped = new InferencePluginError("provider_error", typeof error.message === "string" ? error.message : "Codex turn failed.", false, codeInfo);
  return wrapped;
}

function runEndSummary(result: InferenceRunResult): InferenceRunEndSummary {
  return {
    reason: result.reason,
    ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.compactions?.length ? { compactionCount: result.compactions.length } : {}),
    ...(result.error ? {
      error: {
        code: result.error.code,
        retryable: result.error.retryable,
        ...(result.error.retryAfterMs !== undefined ? { retryAfterMs: result.error.retryAfterMs } : {}),
      },
    } : {}),
  };
}

export class WindlineCodex {
  private context?: PluginContext;
  private config: Config = {};
  private cache?: SessionCache;
  private rpc?: CodexAppServer;
  private authFingerprint = "unknown";
  private authSecretHash = "";
  private authSecretValue?: string;
  private authReady = false;
  private authPromise?: Promise<void>;
  private apiKeyLoginAttempted = false;
  private models?: ModelInfo[];
  private modelContextWindow = new Map<string, number>();
  private readonly activeTurns = new Map<string, TurnState>();
  private readonly compacting = new Map<string, CompactState>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly scratchPaths = new Set<string>();
  private readonly methodNames = new Set(["getCapabilities", "listModels", "run", "compact"]);

  static async open(context: PluginContext): Promise<WindlineCodex> {
    const plugin = new WindlineCodex();
    await plugin.initialize(context);
    return plugin;
  }

  scope(): InferenceScopeProvider {
    const methods = {
      getCapabilities: async (call: CallInfo) => this.getCapabilities(call),
      listModels: async (call: CallInfo) => this.listModels(call),
      run: async (call: CallInfo, req: InferenceRunRequest, opts?: InferenceRunOptions) => this.run(call, req, opts ?? {}),
      compact: async (call: CallInfo, req: InferenceCompactRequest, opts?: InferenceCompactOptions) => this.compact(call, req, opts ?? {}),
    } as InferenceScopeProvider;
    for (const name of this.methodNames) {
      if (typeof (methods as unknown as Record<string, unknown>)[name] !== "function") throw new Error(`Missing inference method: ${name}`);
    }
    return methods;
  }

  async close(): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      if (turn.turnId) void this.rpc?.request("turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }, { timeoutMs: 1_000 }).catch(() => {});
      turn.cancel();
    }
    for (const compact of this.compacting.values()) {
      compact.error = new InferencePluginError("cancelled", "Codex app-server was unloaded.");
      if (compact.turnId) void this.rpc?.request("turn/interrupt", { threadId: compact.threadId, turnId: compact.turnId }, { timeoutMs: 1_000 }).catch(() => {});
      compact.finish();
    }
    await this.rpc?.close();
    this.rpc = undefined;
    for (const path of this.scratchPaths) {
      try { await (await import("node:fs/promises")).rm(path, { recursive: true, force: true }); } catch { /* cleanup is best effort */ }
    }
    this.scratchPaths.clear();
    this.authSecretValue = undefined;
  }

  private async initialize(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = context.config as Config;
    const sessionRoot = join(context.dataDir, "sessions");
    const codexHome = join(sessionRoot, "codex-home");
    const scratch = join(context.dataDir, "scratch");
    await this.ensurePrivateDirectory(context.dataDir);
    await this.ensurePrivateDirectory(sessionRoot);
    await this.ensurePrivateDirectory(codexHome);
    await this.ensurePrivateDirectory(scratch);
    const processHome = join(sessionRoot, "process-home");
    await this.ensurePrivateDirectory(processHome);
    const hasApiKey = Boolean(this.config.apiKey || this.config.apiKeyEnv || this.config.apiKeySecret);
    const configHandle = await open(join(codexHome, "config.toml"),
      fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await configHandle.chmod(0o600);
      await configHandle.writeFile([
      "project_doc_max_bytes = 0",
      "project_doc_fallback_filenames = []",
      "model_auto_compact_token_limit = 2147483647",
      "web_search = \"disabled\"",
      "check_for_update_on_startup = false",
      ...(hasApiKey ? ['cli_auth_credentials_store = "ephemeral"'] : []),
      "[memories]",
      "generate_memories = false",
      "use_memories = false",
      "dedicated_tools = false",
      "[skills]",
      "include_instructions = false",
      "[skills.bundled]",
      "enabled = false",
      "[features]",
      "shell_tool = false",
      "multi_agent_v2 = false",
      "hooks = false",
      "plugin_hooks = false",
      "[tools.experimental_request_user_input]",
      "enabled = false",
      "[tools.update_plan]",
      "enabled = false",
      "[agents]",
      "enabled = false",
      "",
      ].join("\n"), "utf8");
      await configHandle.sync();
    } finally {
      await configHandle.close();
    }
    this.rpc = new CodexAppServer(
      this.config.codexPath || "codex",
      codexHome,
      processHome,
      resolve(context.dataDir),
      this.config.interactionTimeoutMs ?? DEFAULT_INTERACTION_TIMEOUT,
    );
    this.rpc.onMessage((message) => this.onRpcMessage(message));
    this.rpc.onServerRequest((message) => this.onServerRequest(message));
    this.cache = new SessionCache(context.dataDir, this.config.sessionCacheTtlDays ?? 30);
  }

  private async ensurePrivateDirectory(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new InferencePluginError("provider_unavailable", "Codex isolation paths must be real directories.");
    }
    await chmod(path, 0o700);
  }

  private async readApiKey(): Promise<string | undefined> {
    if (this.authSecretValue !== undefined) return this.authSecretValue;
    if (this.config.apiKey) {
      this.authSecretValue = this.config.apiKey;
      this.authSecretHash = hash(this.authSecretValue);
      return this.authSecretValue;
    }
    if (this.config.apiKeyEnv) {
      const value = process.env[this.config.apiKeyEnv];
      if (value) {
        this.authSecretValue = value;
        this.authSecretHash = hash(value);
        return value;
      }
      throw new InferencePluginError("auth", `The configured API key environment variable is unavailable: ${this.config.apiKeyEnv}.`);
    }
    if (this.config.apiKeySecret) {
      const providers = this.context!.scopes.providers("secret@1");
      for (const provider of providers) {
        try {
          const result = await this.context!.scopes.call("secret@1", provider, "get", { id: this.config.apiKeySecret }) as { value?: unknown };
          if (typeof result?.value === "string" && result.value.length) {
            this.authSecretValue = result.value;
            this.authSecretHash = hash(result.value);
            return result.value;
          }
        } catch { /* Try other configured secret providers; failure remains closed without a key. */ }
      }
      throw new InferencePluginError("auth", "The configured Codex API key secret could not be read.");
    }
    return undefined;
  }

  private async ensureServer(): Promise<CodexAppServer> {
    if (!this.rpc) throw new InferencePluginError("provider_unavailable", "Windline Codex is not initialized.", true);
    await this.rpc.start();
    await this.ensureAuth();
    return this.rpc;
  }

  private async ensureAuth(force = false): Promise<void> {
    if (this.authReady && !force) return;
    if (this.authPromise) return this.authPromise;
    const authentication = this.authenticate();
    this.authPromise = authentication;
    try { await authentication; }
    finally { if (this.authPromise === authentication) this.authPromise = undefined; }
  }

  private async authenticate(): Promise<void> {
    const rpc = this.rpc;
    if (!rpc) throw new InferencePluginError("provider_unavailable", "Windline Codex is not initialized.", true);
    let apiKey: string | undefined;
    if (this.config.apiKey || this.config.apiKeyEnv || this.config.apiKeySecret) {
      apiKey = await this.readApiKey();
      if (!this.apiKeyLoginAttempted) {
        this.apiKeyLoginAttempted = true;
        try {
          await rpc.request("account/login/start", { type: "apiKey", apiKey });
        } catch (error) {
          if (error instanceof InferencePluginError && error.inferenceError.code === "provider_unavailable") throw error;
          throw new InferencePluginError("auth", "Codex API key authentication failed.");
        }
      }
    }
    const response = await rpc.request<Record<string, unknown>>("account/read", { refreshToken: false });
    const account = isObject(response.account) ? response.account : undefined;
    if (response.requiresOpenaiAuth === true && !account) throw new InferencePluginError("auth", "Codex is not authenticated in Windline's isolated Codex home.");
    const userId = typeof response.userId === "string" ? response.userId : "";
    const email = account && typeof account.email === "string" ? account.email : "";
    const workspaceName = account && typeof account.workspaceName === "string" ? account.workspaceName : "";
    const authMode = account && typeof account.type === "string" ? account.type : (apiKey ? "apiKey" : "codex-home");
    this.authFingerprint = hash(stable({ authMode, userId, email, workspaceName, key: this.authSecretHash }));
    this.authReady = true;
  }

  private async getCapabilities(call: CallInfo): Promise<ProviderCapabilities> {
    this.requirePermission(call, inferencePermissions.modelsRead);
    return {
      provider: PROVIDER,
      label: "Codex CLI",
      supportsStreaming: true,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsImages: true,
      canDisableNativeTools: false,
      nativeToolsDisabled: false,
      unmediatedNativeTools: nativeToolCapabilities(),
      triggersOwnCompaction: true,
      exposesCompactionBoundary: false,
      supportsNativeCompaction: true,
    };
  }

  private async listModels(call: CallInfo): Promise<ModelInfo[]> {
    this.requirePermission(call, inferencePermissions.modelsRead);
    await this.ensureServer();
    return this.fetchModels();
  }

  private async fetchModels(force = false): Promise<ModelInfo[]> {
    if (this.models && !force) return this.models;
    const rpc = await this.ensureServer();
    const data: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await rpc.request<{ data?: unknown; nextCursor?: unknown }>("model/list", {
        ...(this.config.modelProvider ? { modelProvider: this.config.modelProvider } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 100,
        includeHidden: true,
      });
      if (Array.isArray(page.data)) data.push(...page.data.filter(isObject));
      const nextCursor = typeof page.nextCursor === "string" && page.nextCursor.length ? page.nextCursor : undefined;
      if (nextCursor && (cursors.has(nextCursor) || cursors.size >= 1_000)) {
        throw new InferencePluginError("provider_error", "Codex model pagination did not advance.");
      }
      if (nextCursor) cursors.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
    this.models = data.map((model) => {
      const efforts = Array.isArray(model.supportedReasoningEfforts)
        ? model.supportedReasoningEfforts.flatMap((effort) => isObject(effort) && typeof effort.reasoningEffort === "string" && EFFORTS.includes(effort.reasoningEffort as ReasoningEffort) ? [effort.reasoningEffort as ReasoningEffort] : [])
        : [];
      const serviceTiers = Array.isArray(model.serviceTiers) ? model.serviceTiers.filter(isObject) : [];
      const modalities = Array.isArray(model.inputModalities) ? model.inputModalities : [];
      const id = String(model.id ?? model.model ?? "");
      const contextWindow = Number(model.contextWindow ?? model.contextWindowTokens ?? model.maxContextTokens);
      return {
        provider: PROVIDER,
        id,
        label: String(model.displayName ?? id),
        supportsTools: true,
        supportsStreaming: true,
        supportsStructuredOutput: true,
        supportsImages: modalities.some((modality) => String(modality).toLowerCase() === "image"),
        supportsFast: serviceTiers.some((tier) => String(tier.id).toLowerCase() === "fast"),
        ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
        ...(efforts.length ? { efforts: [...new Set(efforts)] } : {}),
        metadata: {
          hidden: model.hidden === true,
          default: model.isDefault === true,
          serviceTiers: serviceTiers.map((tier) => ({ id: tier.id, name: tier.name })),
          ...(typeof model.description === "string" ? { description: model.description } : {}),
        },
      } satisfies ModelInfo;
    }).filter((model) => model.id.length > 0);
    return this.models;
  }

  private requirePermission(call: CallInfo, permission: string, delegation?: string): void {
    if (delegation) {
      try { this.context!.tokens.verifyDelegation(delegation, { expectedPlugin: this.context!.name }); }
      catch { throw new InferencePluginError("permission_denied", "The inference delegation is invalid for this provider."); }
    }
    const result = delegation
      ? this.context!.permissions.check({ permission, delegation, caller: call.caller })
      : this.context!.permissions.check({ permission, principal: call.caller });
    if (!result.allowed) throw new InferencePluginError("permission_denied", `Permission denied: ${permission}.`);
  }

  private async run(call: CallInfo, original: InferenceRunRequest, opts: InferenceRunOptions): Promise<InferenceRunResult> {
    const runId = original.runId ?? randomUUID();
    const finish = (result: InferenceRunResult): InferenceRunResult => {
      safeCallback(opts.onEvent, {
        type: "finish",
        reason: result.reason,
        ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
        ...(result.structuredOutput === undefined ? {} : { structuredOutput: result.structuredOutput }),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return result;
    };
    if (opts.signal?.aborted) return finish({ reason: "cancelled", text: "" });
    try {
      this.validateRequest(original);
      this.requirePermission(call, inferencePermissions.run, original.delegation);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER), original.delegation);
      if (original.allowNativeTools) {
        if (this.config.allowNativeTools !== true) throw new InferencePluginError("permission_denied", "Native Codex tools are disabled by provider configuration.");
        this.requirePermission(call, inferencePermissions.nativeToolsUse, original.delegation);
      }
      if (opts.signal?.aborted) return finish({ reason: "cancelled", text: "" });
      const event: Record<string, unknown> = {
        provider: PROVIDER,
        ...(runId ? { runId } : {}),
        caller: call.caller,
        ...(original.ownerUserId ? { ownerUserId: original.ownerUserId } : {}),
        model: original.model,
        ...(original.effort ? { effort: original.effort } : {}),
        ...(original.fast === undefined ? {} : { fast: original.fast }),
        ...(original.maxOutputTokens ? { maxOutputTokens: original.maxOutputTokens } : {}),
        messageCount: original.handoff?.entries.length ?? original.messages?.length ?? 0,
        hasSystemPrompt: Boolean(original.systemPrompt),
        hasTools: Boolean(opts.tools?.list().length || original.handoff?.tools.length),
        hasOutputSchema: Boolean(original.outputSchema),
        allowNativeTools: original.allowNativeTools === true,
      };
      let result: InferenceRunResult | undefined;
      const emitted = await this.context!.emit("inference@1", "RunStart", event, async (envelope) => {
        const data = envelope.data as typeof event;
        const effective = { ...original, model: String(data.model ?? original.model) };
        if (Object.hasOwn(data, "effort")) effective.effort = data.effort as ReasoningEffort | undefined;
        if (Object.hasOwn(data, "fast")) effective.fast = data.fast as boolean | undefined;
        if (Object.hasOwn(data, "maxOutputTokens")) effective.maxOutputTokens = data.maxOutputTokens as number | undefined;
        try {
          this.validateRequest(effective);
          result = await this.executeRun(runId, call, effective, opts);
        } catch (error) {
          const mapped = this.safeError(error);
          result = opts.signal?.aborted || mapped.code === "cancelled"
            ? { reason: "cancelled", text: "" }
            : { reason: "error", text: "", error: mapped };
        }
        return runEndSummary(result);
      }, { editableFields: ["/model", "/effort", "/fast", "/maxOutputTokens"] });
      if (emitted.cancelled || !result) {
        const error = { code: "permission_denied", message: "Inference run was rejected by a policy check.", retryable: false } as const;
        return finish({ reason: "error", text: "", error });
      }
      return finish(result);
    } catch (error) {
      const mapped = this.safeError(error);
      if (opts.signal?.aborted || mapped.code === "cancelled") return finish({ reason: "cancelled", text: "" });
      return finish({ reason: "error", text: "", error: mapped });
    }
  }

  private validateRequest(req: InferenceRunRequest): void {
    if (!req || typeof req !== "object" || typeof req.model !== "string" || !req.model.trim()) throw new InferencePluginError("invalid_request", "A model id is required.");
    if (Boolean(req.handoff) === Boolean(req.messages)) throw new InferencePluginError("invalid_request", "Exactly one of messages or handoff is required.");
    if (req.effort && !EFFORTS.includes(req.effort)) throw new InferencePluginError("invalid_request", "Unsupported reasoning effort.");
    if (req.maxOutputTokens !== undefined && (!Number.isInteger(req.maxOutputTokens) || req.maxOutputTokens < 1)) throw new InferencePluginError("invalid_request", "maxOutputTokens must be a positive integer.");
    if (req.maxOutputTokens !== undefined) throw new InferencePluginError("invalid_request", "Codex app-server does not expose a per-turn maxOutputTokens setting.");
    if (req.outputSchema) jsonSchemaValidator(req.outputSchema);
    if (req.messages) {
      if (!Array.isArray(req.messages) || req.messages.length === 0) throw new InferencePluginError("invalid_request", "messages must contain at least one message.");
      for (const message of req.messages) {
        if (!message || typeof message.id !== "string" || !Array.isArray(message.parts)) throw new InferencePluginError("invalid_request", "Invalid inference message.");
      }
    }
    if (req.handoff) {
      const handoff = req.handoff;
      if (handoff.version !== 1 || typeof handoff.sessionId !== "string" || !handoff.sessionId || !Array.isArray(handoff.entries)) throw new InferencePluginError("invalid_request", "Invalid context handoff.");
      const ids = new Set<string>();
      let seq = -Infinity;
      for (const entry of handoff.entries) {
        if (!entry || typeof entry.id !== "string" || ids.has(entry.id) || !Array.isArray(entry.parts) || !Number.isFinite(entry.seq) || entry.seq <= seq) throw new InferencePluginError("invalid_request", "Handoff entries require unique ids and increasing sequence numbers.");
        ids.add(entry.id);
        seq = entry.seq;
        for (const part of entry.parts) {
          if (part.type === "attachment_ref" && (!part.attachmentId || !part.mimeType)) throw new InferencePluginError("invalid_request", "Invalid handoff attachment reference.");
        }
      }
      if (!handoff.input?.fromEntryId || !ids.has(handoff.input.fromEntryId)) throw new InferencePluginError("invalid_request", "handoff.input.fromEntryId must name an entry in the handoff.");
    }
  }

  private async executeRun(runId: string, call: CallInfo, req: InferenceRunRequest, opts: InferenceRunOptions): Promise<InferenceRunResult> {
    const sessionId = req.handoff?.sessionId;
    const run = async (): Promise<InferenceRunResult> => {
      const rpc = await this.ensureServer();
      await this.ensureAuth();
      const models = await this.fetchModels();
      const model = models.find((candidate) => candidate.id === req.model);
      if (!model) throw new InferencePluginError("model_not_found", `Codex model not found: ${req.model}.`);
      const requestedEffort = effortFor(model, req.effort);
      const tools = canonToolSpecs(req.handoff?.tools ?? opts.tools?.list() ?? []);
      const toolHash = hash(stable(tools));
      const promptHash = req.handoff?.systemPromptHash ?? hash(req.systemPrompt ?? "");
      const compatibility = this.compatibility(promptHash, toolHash, req.allowNativeTools === true);
      if (!sessionId) return this.runOneShot(rpc, runId, req, opts, tools, model, requestedEffort);
      return this.withSessionLock(sessionId, async () => {
        const handoff = req.handoff!;
        let record = await this.cache!.get(sessionId);
        let threadId: string | undefined;
        let imported: HandoffEntry[] = [];
        const historyOpts = {
          tokenCap: this.config.handoffTokenCap,
          contextWindow: model.contextWindow ?? this.modelContextWindow.get(req.model),
          ...(record?.contextTokens ? { contextTokens: record.contextTokens } : {}),
          ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        };
        const resume = record && canResume(record, handoff, compatibility);
        if (record && resume) {
          try {
            const response = await rpc.request<Record<string, unknown>>("thread/resume", {
              threadId: record.threadId,
              excludeTurns: true,
              model: req.model,
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              approvalPolicy: req.allowNativeTools ? "on-request" : "untrusted",
              approvalsReviewer: "user",
              sandbox: this.sandboxFor(req.allowNativeTools === true),
              config: this.codexConfigOverrides(),
            });
            threadId = this.threadIdFrom(response, record.threadId);
            imported = missedHistory(record, handoff);
            if (imported.length) {
              const items = historyItems(handoff, imported, historyOpts);
              await rpc.request("thread/inject_items", { threadId, items });
            }
          } catch {
            threadId = undefined;
          }
        }
        if (!threadId) {
          imported = missedHistory(undefined, handoff);
          const startParams = this.threadStartParams(req, tools, false);
          const started = await rpc.request<Record<string, unknown>>("thread/start", startParams);
          threadId = this.threadIdFrom(started);
          if (imported.length) {
            try {
              const items = historyItems(handoff, imported, { ...historyOpts, contextTokens: undefined });
              await rpc.request("thread/inject_items", { threadId, items });
            } catch (error) {
              await this.cache!.delete(sessionId);
              throw error;
            }
          }
          record = undefined;
        }
        const input = await turnInput(req, opts);
        const beforeIndex = handoff.entries.findIndex((entry) => entry.id === handoff.input?.fromEntryId);
        const currentEntryBeforeTurn = beforeIndex > 0 ? handoff.entries[beforeIndex - 1]?.id : record?.seen.at(-1)?.id;
        const turnState = this.newTurnState(threadId, runId, req, opts, currentEntryBeforeTurn, requestedEffort);
        this.activeTurns.set(threadId, turnState);
        let interruptPromise: Promise<unknown> | undefined;
        let interruptSent = false;
        const interrupt = () => {
          if (!turnState.turnId || interruptSent) return;
          interruptSent = true;
          interruptPromise = rpc.request("turn/interrupt", { threadId, turnId: turnState.turnId }, { timeoutMs: 1_000 }).catch(() => undefined);
        };
        const abort = () => {
          interrupt();
          turnState.cancel();
        };
        opts.signal?.addEventListener("abort", abort, { once: true });
        try {
          let response: Record<string, unknown>;
          try {
            response = await rpc.request<Record<string, unknown>>("turn/start", {
              threadId,
              input,
              model: req.model,
              ...(requestedEffort ? { effort: requestedEffort } : {}),
              ...(req.fast && model.supportsFast ? { serviceTierForTurn: "fast" } : {}),
              ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              approvalPolicy: req.allowNativeTools ? "on-request" : "untrusted",
              approvalsReviewer: "user",
              sandboxPolicy: this.sandboxPolicy(req.allowNativeTools === true),
            }, { timeoutMs: 30_000 });
          } catch (error) {
            if (sessionId) await this.cache!.delete(sessionId);
            throw error;
          }
          turnState.accepted = true;
          const turn = isObject(response.turn) ? response.turn : {};
          if (typeof turn.id === "string") turnState.turnId = turn.id;
          if (opts.signal?.aborted) interrupt();
          if (record) {
            await this.cache!.set(sessionId, {
              ...record,
              threadId,
              compatibility,
              model: req.model,
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              ...(requestedEffort ? { effort: requestedEffort } : {}),
              served: [...new Set([...record.served, runId])],
            });
          } else {
            await this.cache!.set(sessionId, {
              threadId,
              compatibility,
              model: req.model,
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              ...(requestedEffort ? { effort: requestedEffort } : {}),
              seen: imported.map((entry) => ({ id: entry.id, hash: entry.hash })),
              served: [runId],
              compactions: [],
            });
          }
          const settled = await this.awaitTurn(turnState, opts.signal);
          if (settled.cancelled || opts.signal?.aborted) {
            interrupt();
            await interruptPromise;
          }
          return await this.resultForTurn(runId, req, turnState, settled.turn, call);
        } catch (error) {
          if (opts.signal?.aborted || turnState.settled) {
            return await this.resultForTurn(runId, req, turnState, { status: "interrupted" }, call, true);
          }
          interrupt();
          await interruptPromise;
          if (sessionId) await this.cache!.delete(sessionId);
          throw error;
        } finally {
          opts.signal?.removeEventListener("abort", abort);
          this.activeTurns.delete(threadId);
        }
      });
    };
    try {
      return await run();
    } catch (error) {
      const mapped = this.safeError(error);
      return { reason: "error", text: "", error: mapped };
    }
  }

  private threadStartParams(req: InferenceRunRequest, tools: InferenceToolSpec[], ephemeral: boolean): Record<string, unknown> {
    const allowNative = req.allowNativeTools === true;
    const params: Record<string, unknown> = {
      model: req.model,
      ...(this.config.modelProvider ? { modelProvider: this.config.modelProvider } : {}),
      cwd: req.workspaceDir ?? resolve(this.context!.dataDir),
      ephemeral,
      approvalPolicy: allowNative ? "on-request" : "untrusted",
      approvalsReviewer: "user",
      sandbox: this.sandboxFor(allowNative),
      ...(req.systemPrompt ? { baseInstructions: req.systemPrompt } : {}),
      config: this.codexConfigOverrides(),
    };
    if (tools.length) {
      params.dynamicTools = tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
    }
    return params;
  }

  private codexConfigOverrides(): Record<string, unknown> {
    return {
      "project_doc_max_bytes": 0,
      "project_doc_fallback_filenames": [],
      "model_auto_compact_token_limit": 2147483647,
      "web_search": "disabled",
      "skills.include_instructions": false,
      "skills.bundled.enabled": false,
      "memories.generate_memories": false,
      "memories.use_memories": false,
      "memories.dedicated_tools": false,
      "features.shell_tool": false,
      "features.multi_agent_v2": false,
      "features.view_image": false,
      "features.hooks": false,
      "features.plugin_hooks": false,
      "tools.experimental_request_user_input.enabled": false,
      "tools.update_plan.enabled": false,
      "agents.enabled": false,
    };
  }

  private async runOneShot(
    rpc: CodexAppServer,
    runId: string,
    req: InferenceRunRequest,
    opts: InferenceRunOptions,
    tools: InferenceToolSpec[],
    model: ModelInfo,
    effort?: ReasoningEffort,
  ): Promise<InferenceRunResult> {
    const started = await rpc.request<Record<string, unknown>>("thread/start", this.threadStartParams(req, tools, true));
    const threadId = this.threadIdFrom(started);
    const state = this.newTurnState(threadId, runId, req, opts, undefined, effort);
    this.activeTurns.set(threadId, state);
    let interruptPromise: Promise<unknown> | undefined;
    let interruptSent = false;
    const interrupt = () => {
      if (!state.turnId || interruptSent) return;
      interruptSent = true;
      interruptPromise = rpc.request("turn/interrupt", { threadId, turnId: state.turnId }, { timeoutMs: 1_000 }).catch(() => undefined);
    };
    const abort = () => {
      interrupt();
      state.cancel();
    };
    opts.signal?.addEventListener("abort", abort, { once: true });
    try {
      const input = await turnInput(req, opts);
      const response = await rpc.request<Record<string, unknown>>("turn/start", {
        threadId,
        input,
        model: req.model,
        ...(effort ? { effort } : {}),
        ...(req.fast && model.supportsFast ? { serviceTierForTurn: "fast" } : {}),
        ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
        approvalPolicy: req.allowNativeTools ? "on-request" : "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: this.sandboxPolicy(req.allowNativeTools === true),
      }, { timeoutMs: 30_000 });
      state.accepted = true;
      const turn = isObject(response.turn) ? response.turn : {};
      if (typeof turn.id === "string") state.turnId = turn.id;
      if (opts.signal?.aborted) interrupt();
      const settled = await this.awaitTurn(state, opts.signal);
      if (settled.cancelled || opts.signal?.aborted) {
        interrupt();
        await interruptPromise;
      }
      return await this.resultForTurn(runId, req, state, settled.turn, undefined);
    } catch (error) {
      if (opts.signal?.aborted || state.settled) return this.resultForTurn(runId, req, state, { status: "interrupted" }, undefined, true);
      interrupt();
      await interruptPromise;
      throw error;
    } finally {
      opts.signal?.removeEventListener("abort", abort);
      this.activeTurns.delete(threadId);
    }
  }

  private newTurnState(
    threadId: string,
    runId: string,
    req: InferenceRunRequest,
    opts: InferenceRunOptions,
    currentEntryBeforeTurn: string | undefined,
    effortUsed?: ReasoningEffort,
  ): TurnState {
    let complete!: (turn: Record<string, unknown>) => void;
    let cancel!: () => void;
    const done = new Promise<{ turn: Record<string, unknown>; cancelled: boolean }>((resolveDone) => {
      complete = (turn) => resolveDone({ turn, cancelled: false });
      cancel = () => resolveDone({ turn: { status: "interrupted" }, cancelled: true });
    });
    return {
      threadId, runId, req, opts, done, complete, cancel,
      text: "", reasoning: "", reasoningItems: new Set(), compactions: [], accepted: false, settled: false,
      ...(effortUsed ? { effortUsed } : {}),
      ...(currentEntryBeforeTurn ? { currentEntryBeforeTurn } : {}),
    };
  }

  private async awaitTurn(state: TurnState, signal?: AbortSignal): Promise<{ turn: Record<string, unknown>; cancelled: boolean }> {
    if (signal?.aborted) state.cancel();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ turn: Record<string, unknown>; cancelled: false }>((_resolve, reject) => {
      timer = setTimeout(() => reject(new InferencePluginError("provider_unavailable", "Codex turn timed out.", true)), TURN_TIMEOUT);
    });
    try { return await Promise.race([state.done, timeout]); }
    finally { if (timer) clearTimeout(timer); }
  }

  private async resultForTurn(
    runId: string,
    req: InferenceRunRequest,
    state: TurnState,
    turn: Record<string, unknown>,
    call?: CallInfo,
    cancelled = false,
  ): Promise<InferenceRunResult> {
    state.settled = true;
    const status = cancelled || turn.status === "interrupted" ? "cancelled" : turn.status;
    let result: InferenceRunResult;
    if (status === "cancelled") {
      result = { reason: "cancelled", text: state.text, ...(state.reasoning ? { reasoning: state.reasoning } : {}), ...(state.usage ? { usage: state.usage } : {}), ...(state.compactions.length ? { compactions: state.compactions } : {}), ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}) };
    } else if (status !== "completed" || state.failed) {
      const error = this.safeError(state.error ?? parseTurnFailure(turn));
      result = { reason: "error", text: state.text, ...(state.reasoning ? { reasoning: state.reasoning } : {}), ...(state.usage ? { usage: state.usage } : {}), ...(state.compactions.length ? { compactions: state.compactions } : {}), ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}), error };
    } else {
      const lastMessage = typeof turn.lastAgentMessage === "string" ? turn.lastAgentMessage : "";
      const text = state.text || lastMessage;
      if (!state.text && lastMessage) safeCallback(state.opts.onEvent, { type: "text_delta", text: lastMessage });
      let structuredOutput: unknown;
      let outputError: InferenceError | undefined;
      if (req.outputSchema) {
        try {
          structuredOutput = JSON.parse(text);
          if (!jsonSchemaValidator(req.outputSchema)(structuredOutput)) throw new Error("Codex output does not match outputSchema.");
        } catch (error) {
          outputError = { code: "provider_error", message: error instanceof Error ? error.message : "Codex returned invalid structured output.", retryable: false };
        }
      }
      result = {
        reason: outputError ? "error" : "stop",
        text,
        ...(state.reasoning ? { reasoning: state.reasoning } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.compactions.length ? { compactions: state.compactions } : {}),
        ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}),
        ...(structuredOutput === undefined ? {} : { structuredOutput }),
        ...(outputError ? { error: outputError } : {}),
      };
    }
    if (req.handoff && call && state.accepted) {
      const sessionId = req.handoff.sessionId;
      const record = await this.cache!.get(sessionId);
      if (record) {
        if (turn.status === "completed" && !cancelled && !state.failed) {
          const currentEntries = req.handoff.entries;
          const reports = [...record.compactions, ...state.compactions];
          await this.cache!.set(sessionId, {
            ...record,
            seen: currentEntries.map((entry) => ({ id: entry.id, hash: entry.hash })),
            served: [...new Set([...record.served, runId])],
            compactions: reports,
            ...(state.usage?.contextTokens !== undefined ? { contextTokens: state.usage.contextTokens } : {}),
          });
        } else {
          await this.cache!.delete(sessionId);
        }
      }
      for (const report of state.compactions) {
        await this.emitCompaction(call, {
          handoff: req.handoff,
          model: req.model,
          runId,
          ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
          ...(req.workspaceDir ? { workspaceDir: req.workspaceDir } : {}),
          trigger: "auto",
        }, report);
      }
    }
    return result;
  }

  private onRpcMessage(message: RpcMessage): void {
    if (message.method === "$process/error") {
      const failure = new InferencePluginError("provider_unavailable", "Codex app-server process failed.", true);
      this.authReady = false;
      this.authFingerprint = "unknown";
      this.authPromise = undefined;
      this.apiKeyLoginAttempted = false;
      this.models = undefined;
      this.modelContextWindow.clear();
      for (const state of this.activeTurns.values()) {
        state.error = failure;
        state.complete({ status: "failed" });
      }
      for (const state of this.compacting.values()) {
        state.error = failure;
        state.finish();
      }
      return;
    }
    if (message.method === "account/updated") {
      this.authReady = false;
      this.models = undefined;
      this.modelContextWindow.clear();
      void this.ensureAuth(true).catch(() => {});
      return;
    }
    const params = isObject(message.params) ? message.params : undefined;
    if (!params || typeof params.threadId !== "string") return;
    const threadId = params.threadId;
    const state = this.activeTurns.get(threadId);
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    if (state && (!state.turnId || !turnId || state.turnId === turnId)) this.onTurnMessage(state, message, params);
    const compact = this.compacting.get(threadId);
    if (compact) this.onCompactMessage(compact, message, params);
  }

  private onTurnMessage(state: TurnState, message: RpcMessage, params: Record<string, unknown>): void {
    if (message.method === "turn/started" && isObject(params.turn) && typeof params.turn.id === "string") state.turnId = params.turn.id;
    if (message.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      state.text += params.delta;
      safeCallback(state.opts.onEvent, { type: "text_delta", text: params.delta });
    }
    if (message.method === "item/reasoning/summaryTextDelta" && typeof params.delta === "string") {
      const itemId = String(params.itemId ?? "");
      state.reasoningItems.add(itemId);
      state.reasoning += params.delta;
      safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: params.delta });
    }
    if (message.method === "item/reasoning/textDelta" && typeof params.delta === "string") {
      const itemId = String(params.itemId ?? "");
      if (!state.reasoningItems.has(itemId)) {
        state.reasoning += params.delta;
        safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: params.delta });
      }
    }
    if (message.method === "item/reasoning/summaryPartAdded") safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: "\n" });
    if (message.method === "item/started" && isObject(params.item)) this.onNativeToolStart(state, params.item);
    if (message.method === "item/completed" && isObject(params.item)) this.onItemCompleted(state, params.item);
    if (message.method === "thread/tokenUsage/updated" && isObject(params.tokenUsage)) this.onUsage(state, params.tokenUsage);
    if (message.method === "error" && params.willRetry !== true) {
      state.failed = true;
      state.error = this.turnError(params.error);
    }
    if (message.method === "turn/completed" && isObject(params.turn)) {
      if (typeof params.turn.id === "string") state.turnId = params.turn.id;
      if (params.turn.status === "failed") state.error = parseTurnFailure(params.turn);
      state.complete(params.turn);
    }
  }

  private onUsage(state: TurnState, value: Record<string, unknown>): void {
    const total = isObject(value.total) ? value.total : {};
    const last = isObject(value.last) ? value.last : {};
    const usage: TokenUsage = {
      inputTokens: Number(total.inputTokens ?? 0),
      outputTokens: Number(total.outputTokens ?? 0),
      ...(typeof total.reasoningOutputTokens === "number" ? { reasoningTokens: total.reasoningOutputTokens } : {}),
      ...(typeof total.cachedInputTokens === "number" ? { cacheReadTokens: total.cachedInputTokens } : {}),
      ...(typeof total.cacheWriteInputTokens === "number" ? { cacheWriteTokens: total.cacheWriteInputTokens } : {}),
      ...(typeof last.totalTokens === "number" ? { contextTokens: last.totalTokens } : {}),
    };
    state.usage = usage;
    if (typeof value.modelContextWindow === "number") {
      state.contextWindow = value.modelContextWindow;
      const modelId = state.req.model;
      this.modelContextWindow.set(modelId, value.modelContextWindow);
    }
    safeCallback(state.opts.onEvent, { type: "usage", usage });
  }

  private onItemCompleted(state: TurnState, item: Record<string, unknown>): void {
    if (item.type === "agentMessage" && typeof item.text === "string" && !state.text) {
      state.text = item.text;
    }
    if (item.type === "contextCompaction") {
      const boundary = state.currentEntryBeforeTurn;
      if (!boundary) return;
      const report: CompactionReport = { owner: "harness", provider: PROVIDER, summary: null, coversThroughMessageId: boundary };
      state.compactions.push(report);
      safeCallback(state.opts.onEvent, { type: "compaction", report });
    }
    if (isNativeTool(item)) {
      safeCallback(state.opts.onEvent, {
        type: "tool_call_end",
        callId: String(item.id ?? "unknown"),
        name: nativeToolName(item),
        mediation: "native",
        result: nativeToolResult(item),
      });
    }
  }

  private onNativeToolStart(state: TurnState, item: Record<string, unknown>): void {
    if (!isNativeTool(item)) return;
    const input = item.command ?? item.changes ?? item.query ?? item;
    safeCallback(state.opts.onEvent, {
      type: "tool_call_start",
      callId: String(item.id ?? "unknown"),
      name: nativeToolName(item),
      input,
      mediation: "native",
    });
  }

  private onCompactMessage(state: CompactState, message: RpcMessage, params: Record<string, unknown>): void {
    if (message.method === "turn/started" && isObject(params.turn) && typeof params.turn.id === "string") state.turnId = params.turn.id;
    if (message.method === "item/completed" && isObject(params.item) && params.item.type === "contextCompaction") state.sawCompaction = true;
    if (message.method === "turn/completed") state.completed = true;
    if (state.sawCompaction && state.completed) state.finish();
  }

  private async onServerRequest(message: RpcMessage): Promise<unknown> {
    const params = isObject(message.params) ? message.params : {};
    if (message.method === "item/tool/call") return this.handleDynamicTool(params);
    if (message.method === "item/commandExecution/requestApproval" || message.method === "item/fileChange/requestApproval") return { decision: "decline" };
    if (message.method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    if (message.method === "item/tool/requestUserInput") return { answers: {} };
    if (message.method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
    throw new Error("Unsupported Codex app-server request.");
  }

  private async handleDynamicTool(params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const state = this.activeTurns.get(threadId);
    const name = String(params.tool ?? "");
    const callId = String(params.callId ?? randomUUID());
    if (!state || !state.opts.tools || state.settled || state.opts.signal?.aborted) return { errorMessage: "Windline tool bridge is unavailable.", success: false };
    let input: unknown = params.arguments ?? {};
    if (typeof input === "string") {
      try { input = JSON.parse(input); } catch { return { errorMessage: "Tool arguments are not valid JSON.", success: false }; }
    }
    safeCallback(state.opts.onEvent, { type: "tool_call_start", callId, name, input, mediation: "windline" });
    let result: InferenceToolResult;
    try {
      result = await state.opts.tools.call(callId, name, input, state.opts.signal ?? new AbortController().signal);
    } catch (error) {
      result = { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool call failed." }], isError: true };
    }
    safeCallback(state.opts.onEvent, { type: "tool_call_end", callId, name, mediation: "windline", result });
    const contentItems = result.content.map((part) => {
      if (part.type === "image") return { type: "inputImage", imageUrl: `data:${part.mimeType};base64,${part.data}` };
      if (part.type === "resource") return { type: "inputText", text: `[Resource ${part.uri}]\n${part.text ?? ""}` };
      return { type: "inputText", text: part.text };
    });
    return { contentItems, success: !result.isError && !result.cancelled };
  }

  private turnError(error: unknown): unknown {
    if (!isObject(error)) return new InferencePluginError("provider_error", "Codex turn failed.");
    const info = isObject(error.codexErrorInfo) ? stable(error.codexErrorInfo) : String(error.codexErrorInfo ?? "other");
    return new InferencePluginError("provider_error", typeof error.message === "string" ? error.message : "Codex turn failed.", false, info);
  }

  private async compact(call: CallInfo, req: InferenceCompactRequest, opts: InferenceCompactOptions): Promise<InferenceCompactResult> {
    try {
      this.requirePermission(call, inferencePermissions.run);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER));
      if (!req || !req.handoff || !req.model || req.instructions) return { status: "unavailable" };
      if (opts.signal?.aborted) throw new InferencePluginError("cancelled", "Native Codex compaction was cancelled.");
      const rpc = await this.ensureServer();
      const sessionId = req.handoff.sessionId;
      return await this.withSessionLock(sessionId, async () => {
        const record = await this.cache!.get(sessionId);
        if (!record || !record.seen.length) return { status: "unavailable" };
        const toolHash = hash(stable(canonToolSpecs(req.handoff.tools)));
        const promptHash = req.handoff.systemPromptHash ?? hash("");
        const compatible = [false, true].some((allowNativeTools) => canResume(
          record,
          req.handoff,
          this.compatibility(promptHash, toolHash, allowNativeTools),
        ));
        if (!compatible || missedHistory(record, req.handoff).length > 0) return { status: "unavailable" };
        try {
          await rpc.request("thread/resume", {
            threadId: record.threadId,
            excludeTurns: true,
            model: req.model,
            ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
            approvalPolicy: "untrusted",
            approvalsReviewer: "user",
            sandbox: "read-only",
          }, { signal: opts.signal });
        } catch {
          if (opts.signal?.aborted) throw new InferencePluginError("cancelled", "Native Codex compaction was cancelled.");
          return { status: "unavailable" };
        }
        const state: CompactState = { threadId: record.threadId, sawCompaction: false, completed: false, finish: () => {} };
        let finish!: () => void;
        const done = new Promise<void>((resolveDone) => { finish = resolveDone; });
        state.finish = finish;
        this.compacting.set(record.threadId, state);
        let attempted = false;
        try {
          attempted = true;
          await rpc.request("thread/compact/start", { threadId: record.threadId }, { timeoutMs: 30_000 });
          await this.waitCompact(done, opts.signal);
          if (state.error) throw state.error;
          const boundary = [...req.handoff.entries].reverse().find((entry) =>
            record.seen.some((seen) => seen.id === entry.id && seen.hash === entry.hash) ||
            (entry.origin?.provider === PROVIDER && typeof entry.origin.runId === "string" && record.served.includes(entry.origin.runId)),
          )?.id;
          if (!boundary) return { status: "unavailable" };
          const report: CompactionReport = { owner: "harness", provider: PROVIDER, summary: null, coversThroughMessageId: boundary };
          await this.cache!.set(sessionId, {
            ...record,
            seen: req.handoff.entries.map((entry) => ({ id: entry.id, hash: entry.hash })),
            compactions: [...record.compactions, report],
          });
          await this.emitCompaction(call, req, report);
          return { status: "compacted", report };
        } catch (error) {
          if (state.turnId) await rpc.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }, { timeoutMs: 1_000 }).catch(() => {});
          if (attempted) await this.cache!.delete(sessionId);
          if (opts.signal?.aborted || error instanceof InferencePluginError && error.inferenceError.code === "cancelled") {
            throw new InferencePluginError("cancelled", "Native Codex compaction was cancelled.");
          }
          throw error;
        } finally {
          this.compacting.delete(record.threadId);
        }
      });
    } catch (error) {
      const mapped = this.safeError(error);
      if (opts.signal?.aborted || mapped.code === "cancelled") throw new InferencePluginError("cancelled", "Native Codex compaction was cancelled.");
      throw new InferencePluginError(mapped.code, mapped.message, mapped.retryable);
    }
  }

  private async waitCompact(done: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new InferencePluginError("cancelled", "Native Codex compaction was cancelled.");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const timed = new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new InferencePluginError("provider_unavailable", "Codex compaction timed out.", true)), TURN_TIMEOUT); });
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new InferencePluginError("cancelled", "Native Codex compaction was cancelled."));
      signal?.addEventListener("abort", abort, { once: true });
    });
    try { await Promise.race([done, timed, aborted]); }
    finally {
      if (timeout) clearTimeout(timeout);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  private async emitCompaction(call: CallInfo, req: InferenceCompactRequest, report: CompactionReport): Promise<void> {
    const data = {
      owner: "harness",
      provider: PROVIDER,
      ...(req.runId ? { runId: req.runId } : {}),
      caller: call.caller,
      ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
      coversThroughMessageId: report.coversThroughMessageId,
    };
    await this.context!.emit("inference@1", "Compaction", data);
  }

  private compatibility(promptHash: string, toolHash: string, nativeTools: boolean): string {
    return hash(stable({
      provider: PROVIDER,
      modelProvider: this.config.modelProvider ?? "default",
      binary: this.config.codexPath ?? "codex",
      auth: this.authFingerprint,
      promptHash,
      toolHash,
      nativeTools,
      sandbox: this.sandboxFor(nativeTools),
      approvalPolicy: nativeTools ? "on-request" : "untrusted",
      nativeToolConfig: this.config.allowNativeTools === true,
    }));
  }

  private sandboxFor(allowNativeTools: boolean): "read-only" | "workspace-write" {
    return allowNativeTools ? (this.config.nativeSandbox ?? "read-only") : "read-only";
  }

  private sandboxPolicy(allowNativeTools: boolean): { type: "readOnly" | "workspaceWrite"; networkAccess: false } {
    return {
      type: this.sandboxFor(allowNativeTools) === "workspace-write" ? "workspaceWrite" : "readOnly",
      networkAccess: false,
    };
  }

  private safeError(error: unknown): InferenceError {
    const mapped = codexError(error);
    if (!this.authSecretValue) return mapped;
    return { ...mapped, message: mapped.message.split(this.authSecretValue).join("[redacted]") };
  }

  private threadIdFrom(response: Record<string, unknown>, fallback?: string): string {
    const thread = isObject(response.thread) ? response.thread : undefined;
    const id = thread?.id;
    if (typeof id === "string" && id) return id;
    if (fallback) return fallback;
    throw new InferencePluginError("provider_error", "Codex app-server did not return a thread id.");
  }

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveCurrent) => { release = resolveCurrent; });
    const queued = previous.then(() => current);
    this.locks.set(sessionId, queued);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.locks.get(sessionId) === queued) this.locks.delete(sessionId);
    }
  }
}

function isNativeTool(item: Record<string, unknown>): boolean {
  return ["commandExecution", "fileChange", "webSearch", "imageView", "imageGeneration", "mcpToolCall", "plan", "collabAgentToolCall"].includes(String(item.type));
}

function nativeToolName(item: Record<string, unknown>): string {
  return String(item.type ?? "native");
}
