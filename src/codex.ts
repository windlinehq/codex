import { NativeLogin } from "./native-login.js";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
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
import { INFERENCE_ERROR_CODES, inferencePermissions } from "@windline/sdk";
import { SessionCache, planResume, type SessionRecord } from "./session.js";
import { historyItemsInternal, turnInputInternal } from "./handoff.js";
import { asInferenceError, InferencePluginError } from "./errors.js";
import { prepareToolFreeCatalog } from "./catalog.js";
import { CodexAppServer, type RpcMessage } from "./rpc.js";
import {
  effectiveHandoffTokenCap,
  effectiveInteractionTimeoutMs,
  effectiveSessionCacheTtlDays,
  configRequiresWindlineToolsOnly,
  parseCodexConfig,
  type CodexConfig,
} from "./config.js";
import { groups, disabledToolGroups, nativeToolCapabilities, nativeToolResult, nativeToolSettings } from "./native.js";

const PROVIDER = "windline-codex";
const TOOL_NAMESPACE = "windline";
const TURN_IDLE_TIMEOUT = 10 * 60_000;
const COMPACT_TIMEOUT = 10 * 60_000;
const LOGIN_TIMEOUT = 10 * 60_000;
const EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const toolNamePattern = /^[a-zA-Z0-9_-]+$/;
const NATIVE_TOOL_TYPES = new Set([
  "commandExecution", "fileChange", "webSearch", "imageView",
  "imageGeneration", "mcpToolCall", "plan", "collabAgentToolCall", "sleep",
]);
const VALIDATOR_CACHE_MAX = 256;
const sharedAjv = new Ajv2020({ allErrors: false, strict: false, validateFormats: false });
const validatorCache = new Map<string, (value: unknown) => boolean>();

type RequestValidation = {
  outputValidator?: (value: unknown) => boolean;
  handoffShapeValid: boolean;
};

type SteerHandler = (text: string) => Promise<void>;

// The pinned SDK predates the optional steering callback.
type CodexRunOptions = InferenceRunOptions & {
  registerSteer?: (handler: SteerHandler | undefined) => void;
};

type TurnState = {
  noteActivity?: () => void;
  threadId: string;
  turnId?: string;
  done: Promise<{ turn: Record<string, unknown>; cancelled: boolean }>;
  complete(turn: Record<string, unknown>): void;
  cancel(): boolean;
  fail(error: unknown): void;
  interrupt?: () => void;
  controller: AbortController;
  allowedTools: Set<string>;
  toolCalls: Set<string>;
  pendingFilePaths: Map<string, string[]>;
  terminal?: "completed" | "cancelled" | "failed";
  runId: string;
  req: InferenceRunRequest;
  opts: InferenceRunOptions;
  textParts: string[];
  hasText: boolean;
  reasoningParts: string[];
  reasoningItems: Set<string>;
  usage?: TokenUsage;
  contextWindow?: number;
  compactions: CompactionReport[];
  error?: unknown;
  failed?: boolean;
  accepted: boolean;
  settled: boolean;
  pendingSteer?: Promise<void>;
  steerNeedsRebuild?: boolean;
  effortUsed?: ReasoningEffort;
  currentEntryBeforeTurn?: string;
};

type CompactState = {
  threadId: string;
  turnId?: string;
  awaitingTurnStart?: boolean;
  sawCompaction: boolean;
  completed: boolean;
  terminal: boolean;
  cancelled?: boolean;
  interrupt?: () => void;
  error?: unknown;
  finish(): void;
};

type LoginCompletion = { success: boolean };

export type CodexLoginPrompt = { url: string; userCode?: string };

export type CodexAuthStatus = {
  signedIn: boolean;
  accountType?: string;
  requiresOpenaiAuth: boolean;
  authSource: "config" | "codex-home";
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function updateStable(hasher: Hash, value: unknown): void {
  if (Array.isArray(value)) {
    hasher.update("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hasher.update(",");
      updateStable(hasher, value[i]);
    }
    hasher.update("]");
    return;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    hasher.update("{");
    for (let i = 0; i < keys.length; i += 1) {
      if (i > 0) hasher.update(",");
      const key = keys[i]!;
      hasher.update(JSON.stringify(key));
      hasher.update(":");
      updateStable(hasher, object[key]);
    }
    hasher.update("}");
    return;
  }
  hasher.update(JSON.stringify(value) ?? "null");
}

function hashStable(value: unknown): string {
  const hasher = createHash("sha256");
  updateStable(hasher, value);
  return hasher.digest("hex");
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const secretField = /(?:secret|token|password|passwd|credential|authorization|api[-_]?key|private[-_]?key|cookie)/i;

function redactSensitiveText(value: string): string {
  return value
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, "$1 [REDACTED]")
    .replace(/((?:--?)?(?:api[-_]?key|access[-_]?token|auth(?:orization)?|client[-_]?secret|credential|password|passwd|private[-_]?key|secret|token)(?:=|\s*:\s*|\s+))(["']?)[^\s"',;&]+\2/gi, "$1[REDACTED]")
    .replace(/((?:^|\s)[A-Z0-9_]*(?:API_KEY|AUTH|CREDENTIAL|PASSWORD|PASSWD|SECRET|TOKEN)[A-Z0-9_]*=)(["']?)[^\s"']+\2/gi, "$1[REDACTED]")
    .replace(/([?&](?:access_token|api_key|auth|key|password|secret|signature|token)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1[REDACTED]@");
}

function decisionText(value: string): string {
  const safe = redactSensitiveText(value);
  if (safe.length <= 4096) return safe;
  // Make omissions explicit and preserve trailing shell operations for review.
  return `${safe.slice(0, 2000)} … [${safe.length - 4000} characters omitted] … ${safe.slice(-2000)}`;
}

function safeDecisionValue(value: unknown, parentKey = "", depth = 0): unknown {
  if (secretField.test(parentKey) || depth > 8) return undefined;
  if (typeof value === "string") return decisionText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 100).map((entry) => safeDecisionValue(entry, parentKey, depth + 1));
    if (value.length > 100) items.push(`[${value.length - 100} more items omitted]`);
    return items;
  }
  if (!isObject(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 100)) {
    if (secretField.test(key)) continue;
    const safe = safeDecisionValue(entry, key, depth + 1);
    if (safe !== undefined) result[key] = safe;
  }
  return result;
}

function safeCommand(value: unknown): string | string[] | undefined {
  if (typeof value === "string" && value.trim()) return decisionText(value);
  if (Array.isArray(value) && value.length > 0 && value.length <= 100 && typeof value[0] === "string" && value[0].trim() &&
      value.every((part) => typeof part === "string")) {
    const parts = value.map((part) => decisionText(part as string));
    for (let index = 0; index < parts.length; index++) {
      if (/^--?(?:api[-_]?key|access[-_]?token|auth(?:orization)?|client[-_]?secret|credential|password|passwd|private[-_]?key|secret|token)$/i.test(parts[index]) && index + 1 < parts.length) {
        parts[index + 1] = "[REDACTED]";
      }
    }
    return parts;
  }
  return undefined;
}

function nonEmptyObject(value: unknown): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length > 0;
}

function safeCallback(callback: InferenceRunOptions["onEvent"], event: InferenceStreamEvent): void {
  try { callback?.(event); } catch { /* A consumer callback must not break protocol settlement. */ }
}

function cancelledError(message = "The Codex request was cancelled."): InferencePluginError {
  return new InferencePluginError("cancelled", message);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelledError();
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(cancelledError()); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
    if (signal.aborted) abort();
  });
}

function turnIdFrom(params: Record<string, unknown>): string | undefined {
  if (typeof params.turnId === "string") return params.turnId;
  return isObject(params.turn) && typeof params.turn.id === "string" ? params.turn.id : undefined;
}

function turnWasCancelled(state: TurnState): boolean {
  return state.terminal === "cancelled";
}

function waitBriefly(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!isObject(part)) return [];
    return typeof part.text === "string" ? [part.text] : [];
  }).join("");
}

function displayValue(value: unknown): string {
  const safe = safeDecisionValue(value);
  return typeof safe === "string" ? safe : stable(safe);
}

function optionalDetail(label: string, value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  return [`${label}: ${displayValue(value)}`];
}

function jsonSchemaValidator(schema: Record<string, unknown>): (value: unknown) => boolean {
  let cacheKey: string | undefined;
  try {
    cacheKey = JSON.stringify(schema);
  } catch {
    // Fall through to uncached compile to preserve exact error message.
  }
  if (cacheKey !== undefined) {
    const cached = validatorCache.get(cacheKey);
    if (cached) {
      validatorCache.delete(cacheKey);
      validatorCache.set(cacheKey, cached);
      return cached;
    }
  }
  try {
    const isolated = cacheKey === undefined || cacheKey.includes('"$id"') || cacheKey.includes('"$dynamicAnchor"');
    const ajv = isolated
      ? new Ajv2020({ allErrors: false, strict: false, validateFormats: false })
      : sharedAjv;
    const validator = ajv.compile(schema) as (value: unknown) => boolean;
    if (cacheKey !== undefined) {
      if (validatorCache.size >= VALIDATOR_CACHE_MAX) {
        const oldest = validatorCache.keys().next().value;
        if (oldest !== undefined) validatorCache.delete(oldest);
      }
      validatorCache.set(cacheKey, validator);
    }
    return validator;
  } catch (error) {
    throw new InferencePluginError("invalid_request", `Invalid outputSchema: ${error instanceof Error ? error.message : "schema compilation failed"}.`);
  }
}

function turnSpeed(model: ModelInfo, fast?: boolean) {
  if (!model.supportsFast || fast === undefined) return {};
  // "default" explicitly requests standard speed, including on priority-by-default models.
  return { serviceTierForTurn: fast ? model.metadata?.fastTier : "default" };
}

function effortFor(model: ModelInfo | undefined, requested?: ReasoningEffort): ReasoningEffort | undefined {
  if (!requested) return undefined;
  const supported = (model?.efforts ?? []).filter((effort) => EFFORTS.includes(effort)).sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  if (!supported.length) return undefined;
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
  private closed = false;
  login!: NativeLogin;
  private context?: PluginContext;
  private config: CodexConfig = {};
  private cache?: SessionCache;
  private rpc?: CodexAppServer;
  private authFingerprint = "unknown";
  private authSecretHash = "";
  private authSecretValue?: string;
  private authReady = false;
  private authPromise?: Promise<void>;
  private apiKeyLoginAttempted = false;
  private models?: ModelInfo[];
  private modelsLoad?: Promise<ModelInfo[]>;
  private modelsGeneration = 0;
  private cachedScope?: InferenceScopeProvider;
  private catalogError?: InferencePluginError;
  private toolFreeCatalog?: Awaited<ReturnType<typeof prepareToolFreeCatalog>>;
  private disabledGroups = disabledToolGroups();
  private operatorDisabledGroups = disabledToolGroups();
  private modelContextWindow = new Map<string, number>();
  private readonly activeTurns = new Map<string, TurnState>();
  private readonly completedTurnIds = new Map<string, string>();
  private readonly retiredTurns = new Map<string, TurnState>();
  private readonly retiredTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly compacting = new Map<string, CompactState>();
  private readonly retiredCompactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private locks = new Map<string, Promise<void>>();
  private readonly scratchPaths = new Set<string>();
  private readonly loginWaiters = new Map<string, (completion: LoginCompletion) => void>();
  private readonly loginCompletions = new Map<string, LoginCompletion>();
  private cliLoginInProgress = false;
  private readonly methodNames = new Set(["getCapabilities", "listModels", "run", "compact"]);

  static async open(context: PluginContext, config: CodexConfig = parseCodexConfig(context.config.get())): Promise<WindlineCodex> {
    const plugin = new WindlineCodex();
    await plugin.initialize(context, config);
    return plugin;
  }

  // Each app-server reads its catalog at launch. Keep in-flight requests on
  // their original server while serializing writes to the same session cache.
  async prepareConfig(config: CodexConfig): Promise<WindlineCodex> {
    const next = new WindlineCodex();
    next.locks = this.locks;
    next.login = this.login;
    try {
      await next.initialize(this.context!, config, true);
      return next;
    } catch {
      await next.close();
      next.context = this.context;
      next.config = config;
      next.operatorDisabledGroups = disabledToolGroups(config.disabledTools);
      next.disabledGroups = new Set([...next.operatorDisabledGroups, ...disabledToolGroups(config.userDisabledTools)]);
      next.cache = this.cache;
      next.catalogError = new InferencePluginError("provider_unavailable", "Could not apply the committed Codex configuration. Restart Windline to retry.");
      return next;
    }
  }

  isCodexToolsOnly(): boolean {
    return configRequiresWindlineToolsOnly(this.config) ||
      Boolean(this.toolFreeCatalog || this.catalogError);
  }

  canUserDisableNativeGroup(group: string): boolean {
    return this.config.allowNativeTools === true && !this.operatorDisabledGroups.has(group as typeof groups[number]);
  }

  configDisplays() {
    let toolAccess;
    if (this.catalogError) {
      toolAccess = { title: "Codex tool catalog", group: "Codex tools", text: this.catalogError.message, tone: "danger" as const };
    } else if (this.isCodexToolsOnly()) {
      toolAccess = { title: "Codex tool access", group: "Codex tools", text: "Native Codex tools are disabled for new requests.", tone: "warning" as const };
    } else if (this.config.allowNativeTools !== true) {
      toolAccess = { title: "Codex tool access", group: "Codex tools", text: "Native Codex tools require operator configuration and a separate permission grant.", tone: "neutral" as const };
    } else {
      toolAccess = { title: "Codex tool access", group: "Codex tools", text: "Native Codex tools remain subject to operator configuration and inference permissions.", tone: "success" as const };
    }

    return [toolAccess, {
      title: "New inference runs",
      group: "Runtime",
      text: this.config.pauseNewRuns === true ? "Paused. Active runs and model discovery continue." : "Accepted.",
      tone: this.config.pauseNewRuns === true ? "warning" as const : "success" as const,
    }, {
      title: "Effective runtime limits",
      group: "Runtime",
      text: `Request timeout: ${effectiveInteractionTimeoutMs(this.config)} ms; session cache: ${effectiveSessionCacheTtlDays(this.config)} days; handoff history: ${effectiveHandoffTokenCap(this.config)} tokens.`,
    }];
  }

  applyLiveConfig(config: CodexConfig): void {
    this.config = {
      ...this.config,
      userHandoffTokenCap: config.userHandoffTokenCap,
      pauseNewRuns: config.pauseNewRuns,
    };
  }

  private warn(message: string): void {
    try { this.context?.log(message); } catch { /* Diagnostics must not interrupt a run. */ }
  }

  scope(): InferenceScopeProvider {
    if (this.cachedScope) return this.cachedScope;
    const methods = {
      getCapabilities: async (call: CallInfo) => this.getCapabilities(call),
      listModels: async (call: CallInfo) => this.listModels(call),
      run: async (call: CallInfo, req: InferenceRunRequest, opts?: CodexRunOptions) => this.run(call, req, opts ?? {}),
      compact: async (call: CallInfo, req: InferenceCompactRequest, opts?: InferenceCompactOptions) => this.compact(call, req, opts ?? {}),
    } as InferenceScopeProvider;
    for (const name of this.methodNames) {
      if (typeof (methods as unknown as Record<string, unknown>)[name] !== "function") throw new Error(`Missing inference method: ${name}`);
    }
    this.cachedScope = methods;
    return methods;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const turn of this.activeTurns.values()) {
      if (turn.turnId) void this.rpc?.request("turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }, { timeoutMs: 1_000 }).catch(() => {});
      turn.cancel();
    }
    for (const timer of this.retiredTurnTimers.values()) clearTimeout(timer);
    this.retiredTurnTimers.clear();
    this.retiredTurns.clear();
    for (const timer of this.retiredCompactTimers.values()) clearTimeout(timer);
    this.retiredCompactTimers.clear();
    for (const compact of this.compacting.values()) {
      compact.error = new InferencePluginError("cancelled", "Codex app-server was unloaded.");
      compact.cancelled = true;
      compact.terminal = true;
      if (compact.turnId) void this.rpc?.request("turn/interrupt", { threadId: compact.threadId, turnId: compact.turnId }, { timeoutMs: 1_000 }).catch(() => {});
      compact.finish();
    }
    this.compacting.clear();
    await this.rpc?.close();
    this.rpc = undefined;
    for (const path of this.scratchPaths) {
      try { await rm(path, { recursive: true, force: true }); } catch { /* cleanup is best effort */ }
    }
    this.scratchPaths.clear();
    for (const resolve of this.loginWaiters.values()) resolve({ success: false });
    this.loginWaiters.clear();
    this.loginCompletions.clear();
    this.authSecretValue = undefined;
  }

  async cliLogin(deviceCode: boolean, showPrompt: (prompt: CodexLoginPrompt) => void): Promise<void> {
    if (this.hasConfiguredApiKey()) {
      throw new InferencePluginError(
        "invalid_request",
        "ChatGPT OAuth login is unavailable while an API key setting is configured. Remove apiKey, apiKeyEnv, or apiKeySecret from [windline-codex] first.",
      );
    }
    const rpc = await this.startServer();
    this.cliLoginInProgress = true;
    let loginId: string | undefined;
    let interrupted = false;
    let cancelRequest: Promise<void> | undefined;
    let signalResolve!: () => void;
    const signal = new Promise<void>((resolve) => { signalResolve = resolve; });
    const cancel = () => {
      interrupted = true;
      signalResolve();
      if (loginId) cancelRequest = this.cancelLogin(rpc, loginId);
    };
    process.once("SIGINT", cancel);
    try {
      const result = await rpc.request<Record<string, unknown>>("account/login/start", {
        type: deviceCode ? "chatgptDeviceCode" : "chatgpt",
      });
      loginId = typeof result.loginId === "string" ? result.loginId : undefined;
      if (!loginId) throw new InferencePluginError("provider_error", "Codex did not return a login identifier.");
      const url = safeHttpsUrl(deviceCode ? result.verificationUrl : result.authUrl);
      const userCode = deviceCode && typeof result.userCode === "string" && /^[A-Za-z0-9-]{1,32}$/.test(result.userCode)
        ? result.userCode
        : undefined;
      if (!url || (deviceCode && !userCode)) throw new InferencePluginError("provider_error", "Codex returned invalid login details.");
      const completion = this.waitForLogin(loginId);
      showPrompt({ url, ...(userCode ? { userCode } : {}) });
      if (interrupted) {
        await (cancelRequest ?? this.cancelLogin(rpc, loginId)).catch(() => undefined);
        throw new InferencePluginError("cancelled", "Codex login was cancelled.");
      }
      const outcome = await Promise.race([
        completion,
        signal.then(() => ({ success: false, interrupted: true } as const)),
      ]);
      if ("interrupted" in outcome) {
        await (cancelRequest ?? this.cancelLogin(rpc, loginId)).catch(() => undefined);
        throw new InferencePluginError("cancelled", "Codex login was cancelled.");
      }
      if (!outcome.success) throw new InferencePluginError("auth", "Codex login failed.");
      this.authReady = false;
      this.authFingerprint = "unknown";
      this.models = undefined;
      this.modelsLoad = undefined;
      this.modelsGeneration += 1;
      this.modelContextWindow.clear();
    } finally {
      this.cliLoginInProgress = false;
      process.removeListener("SIGINT", cancel);
      if (loginId) {
        this.loginWaiters.get(loginId)?.({ success: false });
        this.loginWaiters.delete(loginId);
        this.loginCompletions.delete(loginId);
      }
    }
  }

  async cliStatus(): Promise<CodexAuthStatus> {
    const rpc = await this.startServer();
    const configuredKey = this.hasConfiguredApiKey();
    if (configuredKey) await this.applyConfiguredApiKey(rpc);
    const response = await rpc.request<Record<string, unknown>>("account/read", { refreshToken: false });
    const account = isObject(response.account) ? response.account : undefined;
    const requiresOpenaiAuth = response.requiresOpenaiAuth === true;
    return {
      signedIn: Boolean(account),
      ...(account && typeof account.type === "string" ? { accountType: account.type } : {}),
      requiresOpenaiAuth,
      authSource: configuredKey ? "config" : "codex-home",
    };
  }

  async cliLogout(): Promise<boolean> {
    const rpc = await this.startServer();
    await rpc.request("account/logout", {});
    this.authReady = false;
    this.authFingerprint = "unknown";
    this.apiKeyLoginAttempted = false;
    this.models = undefined;
    this.modelsLoad = undefined;
    this.modelsGeneration += 1;
    this.modelContextWindow.clear();
    return this.hasConfiguredApiKey();
  }

  async cliModels(): Promise<ModelInfo[]> {
    await this.ensureServer();
    return this.fetchModels(true);
  }

  private async initialize(context: PluginContext, config: CodexConfig, switching = false): Promise<void> {
    this.context = context;
    this.config = config;
    this.login ??= new NativeLogin(context, ["sessions", "codex-home", "auth.json"], !!(config.apiKey || config.apiKeyEnv || config.apiKeySecret));
    this.operatorDisabledGroups = disabledToolGroups(config.disabledTools);
    this.disabledGroups = new Set([...this.operatorDisabledGroups, ...disabledToolGroups(config.userDisabledTools)]);
    const sessionRoot = join(context.dataDir, "sessions");
    const codexHome = join(sessionRoot, "codex-home");
    const scratch = join(context.dataDir, "scratch");
    await this.ensurePrivateDirectory(context.dataDir);
    await this.ensurePrivateDirectory(sessionRoot);
    await this.ensurePrivateDirectory(codexHome);
    await this.ensurePrivateDirectory(scratch);
    const processHome = join(sessionRoot, "process-home");
    await this.ensurePrivateDirectory(processHome);
    if (this.isCodexToolsOnly()) {
      try {
        this.toolFreeCatalog = await prepareToolFreeCatalog(this.config.codexPath || "codex", codexHome, scratch);
      } catch (error) {
        // Never fall back to a broader tool catalog when the requested mode
        // cannot be prepared. Keep the configuration visible and fail closed.
        if (!(error instanceof InferencePluginError)) throw error;
        this.catalogError = new InferencePluginError("provider_unavailable", error.message);
      }
    }
    if (!switching) await this.writeProfile(codexHome);
    // The shared profile contains only operator defaults. Apply narrower
    // choices to this server and to every thread it opens.
    const excluded = groups.filter(group => config.userDisabledTools?.includes(group));
    this.rpc = new CodexAppServer(
      this.config.codexPath || "codex",
      codexHome,
      processHome,
      resolve(context.dataDir),
      effectiveInteractionTimeoutMs(this.config),
      this.toolFreeCatalog ? this.toolSettings(false)
        : excluded.length ? this.toolSettings(this.config.allowNativeTools === true) : {},
    );
    this.rpc.onMessage((message) => this.onRpcMessage(message));
    this.rpc.onServerRequest((message) => this.onServerRequest(message));
    this.cache = new SessionCache(context.dataDir, effectiveSessionCacheTtlDays(this.config));
  }

  private async writeProfile(codexHome: string): Promise<void> {
    const hasApiKey = this.hasConfiguredApiKey();
    const configHandle = await open(join(codexHome, "config.toml"),
      fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await configHandle.chmod(0o600);
      await configHandle.writeFile([
      "project_doc_max_bytes = 0",
      "project_doc_fallback_filenames = []",
      "model_auto_compact_token_limit = 2147483647",
      ...Object.entries(nativeToolSettings(this.disabledGroups, this.config.allowNativeTools === true))
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
      "check_for_update_on_startup = false",
      ...(hasApiKey ? ['cli_auth_credentials_store = "ephemeral"'] : []),
      "features.hooks = false",
      "features.plugin_hooks = false",
      "[memories]",
      "generate_memories = false",
      "use_memories = false",
      "dedicated_tools = false",
      "[skills]",
      "include_instructions = false",
      "[skills.bundled]",
      "enabled = false",
      "",
      ].join("\n"), "utf8");
      await configHandle.sync();
    } finally {
      await configHandle.close();
    }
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
      const reference = this.config.apiKeySecret;
      const parsed = /^secret:([^:]+)(?::([^:]+))?$/.exec(reference);
      const id = parsed?.[1] ?? reference;
      const providers = this.context!.scopes.providers("secret@1");
      const provider = parsed?.[2] ?? (providers.length === 1 ? providers[0] : undefined);
      if (provider && providers.includes(provider) && (parsed || !reference.startsWith("secret:"))) {
        try {
          const result = await this.context!.scopes.call("secret@1", provider, "get", { id }) as { value?: unknown };
          if (typeof result?.value === "string" && result.value.trim()) {
            this.authSecretValue = result.value;
            this.authSecretHash = hash(result.value);
            return result.value;
          }
        } catch { /* Do not expose provider diagnostics or try a different provider. */ }
      }
      throw new InferencePluginError("auth", "The configured Codex API key secret could not be read.");
    }
    return undefined;
  }

  private hasConfiguredApiKey(): boolean {
    return Boolean(this.config.apiKey || this.config.apiKeyEnv || this.config.apiKeySecret);
  }

  private async applyConfiguredApiKey(rpc: CodexAppServer): Promise<void> {
    if (!this.hasConfiguredApiKey() || this.apiKeyLoginAttempted) return;
    const apiKey = await this.readApiKey();
    if (!apiKey) throw new InferencePluginError("auth", "The configured Codex API key is unavailable.");
    this.apiKeyLoginAttempted = true;
    try {
      await rpc.request("account/login/start", { type: "apiKey", apiKey });
    } catch (error) {
      this.apiKeyLoginAttempted = false;
      if (error instanceof InferencePluginError && error.inferenceError.code === "provider_unavailable") throw error;
      throw new InferencePluginError("auth", "Codex API key authentication failed.");
    }
  }

  private async startServer(): Promise<CodexAppServer> {
    if (this.catalogError) throw this.catalogError;
    if (this.closed) throw new InferencePluginError("provider_unavailable", "Windline Codex is unloaded.", true);
    if (!this.rpc) throw new InferencePluginError("provider_unavailable", "Windline Codex is not initialized.", true);
    await this.rpc.start();
    return this.rpc;
  }

  private async ensureServer(): Promise<CodexAppServer> {
    const rpc = await this.startServer();
    await this.ensureAuth();
    return rpc;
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
    await this.applyConfiguredApiKey(rpc);
    const apiKey = this.hasConfiguredApiKey() ? await this.readApiKey() : undefined;
    const response = await rpc.request<Record<string, unknown>>("account/read", { refreshToken: false });
    const account = isObject(response.account) ? response.account : undefined;
    if (response.requiresOpenaiAuth === true && !account) throw new InferencePluginError("auth", "Codex is not authenticated in Windline's isolated Codex home.");
    const userId = typeof response.userId === "string" ? response.userId : "";
    const email = account && typeof account.email === "string" ? account.email : "";
    const workspaceName = account && typeof account.workspaceName === "string" ? account.workspaceName : "";
    const authMode = account && typeof account.type === "string" ? account.type : (apiKey ? "apiKey" : "codex-home");
    this.authFingerprint = hashStable({ authMode, userId, email, workspaceName, key: this.authSecretHash });
    this.authReady = true;
  }

  private waitForLogin(loginId: string): Promise<LoginCompletion> {
    const completed = this.loginCompletions.get(loginId);
    if (completed) {
      this.loginCompletions.delete(loginId);
      return Promise.resolve(completed);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.loginWaiters.delete(loginId);
        reject(new InferencePluginError("provider_unavailable", "Codex login timed out.", true));
      }, LOGIN_TIMEOUT);
      this.loginWaiters.set(loginId, (completion) => {
        clearTimeout(timer);
        resolve(completion);
      });
    });
  }

  private async cancelLogin(rpc: CodexAppServer, loginId: string): Promise<void> {
    await rpc.request("account/login/cancel", { loginId }, { timeoutMs: 2_000 });
  }

  private async getCapabilities(call: CallInfo): Promise<ProviderCapabilities> {
    this.requirePermission(call, inferencePermissions.modelsRead);
    const toolsDisabled = this.isCodexToolsOnly();
    const runBlockedReason = this.catalogError?.message ?? (!toolsDisabled && this.config.allowNativeTools !== true
      ? "Codex requires windline-codex.allowNativeTools in config.toml."
      : this.config.pauseNewRuns === true ? "New Codex runs are paused in plugin configuration." : undefined);
    return {
      ...(runBlockedReason ? { runBlockedReason } : {}),
      provider: PROVIDER,
      label: "Codex CLI",
      supportsStreaming: true,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsImages: true,
      canDisableNativeTools: toolsDisabled,
      nativeToolsDisabled: toolsDisabled,
      unmediatedNativeTools: toolsDisabled ? [] : nativeToolCapabilities(this.disabledGroups, this.config.allowNativeTools === true),
      triggersOwnCompaction: true,
      exposesCompactionBoundary: false,
      supportsNativeCompaction: true,
    };
  }

  private async listModels(call: CallInfo): Promise<ModelInfo[]> {
    this.requirePermission(call, inferencePermissions.modelsRead);
    if (this.models && this.authReady && !this.closed && !this.catalogError) return this.models;
    return this.login.use(async () => {
      await this.ensureServer();
      return this.fetchModels();
    });
  }

  private async fetchModels(force = false, signal?: AbortSignal): Promise<ModelInfo[]> {
    throwIfAborted(signal);
    if (this.models && !force) return this.models;
    if (!force && this.modelsLoad) return abortable(this.modelsLoad, signal);
    const generation = this.modelsGeneration;
    const rpcSignal = force ? signal : undefined;
    const load = (async () => {
      const rpc = await abortable(this.ensureServer(), rpcSignal);
      const data: Record<string, unknown>[] = [];
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await rpc.request<{ data?: unknown; nextCursor?: unknown }>("model/list", {
          ...(this.config.modelProvider ? { modelProvider: this.config.modelProvider } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 100,
          includeHidden: true,
        }, { signal: rpcSignal });
        if (Array.isArray(page.data)) data.push(...page.data.filter(isObject));
        const nextCursor = typeof page.nextCursor === "string" && page.nextCursor.length ? page.nextCursor : undefined;
        if (nextCursor && (cursors.has(nextCursor) || cursors.size >= 1_000)) {
          throw new InferencePluginError("provider_error", "Codex model pagination did not advance.");
        }
        if (nextCursor) cursors.add(nextCursor);
        cursor = nextCursor;
      } while (cursor);
      throwIfAborted(rpcSignal);
      const parsed = data.map((model, pickerOrder) => {
        const efforts = Array.isArray(model.supportedReasoningEfforts)
          ? model.supportedReasoningEfforts.flatMap((effort) => isObject(effort) && typeof effort.reasoningEffort === "string" && EFFORTS.includes(effort.reasoningEffort as ReasoningEffort) ? [effort.reasoningEffort as ReasoningEffort] : [])
          : [];
        const serviceTiers = Array.isArray(model.serviceTiers) ? model.serviceTiers.filter(isObject) : [];
        const tierIds = serviceTiers.map((tier) => tier.id);
        const fastTier = tierIds.includes("priority") ? "priority"
          : tierIds.includes("fast") ? "fast"
          : Array.isArray(model.additionalSpeedTiers) && model.additionalSpeedTiers.includes("fast") ? "priority"
          : undefined;
        const modalities = Array.isArray(model.inputModalities) ? model.inputModalities : [];
        const id = String(model.id ?? model.model ?? "");
        const contextWindow = Number(model.contextWindow ?? model.contextWindowTokens ?? model.maxContextTokens);
        const rawVisibility = typeof model.visibility === "string" ? model.visibility.toLowerCase() : undefined;
        const visibility = rawVisibility === "list" || rawVisibility === "hide" || rawVisibility === "none"
          ? rawVisibility
          : model.hidden === true ? "hide" : "list";
        return {
          provider: PROVIDER,
          id,
          label: String(model.displayName ?? id),
          supportsTools: true,
          supportsStreaming: true,
          supportsStructuredOutput: true,
          supportsImages: modalities.some((modality) => String(modality).toLowerCase() === "image"),
          supportsFast: !!fastTier,
          ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
          ...(efforts.length ? { efforts: [...new Set(efforts)] } : {}),
          metadata: {
            ...(fastTier ? { fastTier } : {}),
            visibility,
            pickerOrder,
            hidden: visibility !== "list" || model.hidden === true,
            default: model.isDefault === true,
            serviceTiers: serviceTiers.map((tier) => ({ id: tier.id, name: tier.name })),
            ...(typeof model.description === "string" ? { description: model.description } : {}),
          },
        } satisfies ModelInfo;
      }).filter((model) => model.id.length > 0 && (!this.toolFreeCatalog || this.toolFreeCatalog.models.has(model.id)));
      if (!this.closed && generation === this.modelsGeneration) this.models = parsed;
      return parsed;
    })();
    if (!force) {
      this.modelsLoad = load;
      void load.finally(() => {
        if (this.modelsLoad === load) this.modelsLoad = undefined;
      }).catch(() => undefined);
    }
    return abortable(load, signal);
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

  private async run(call: CallInfo, original: InferenceRunRequest, opts: CodexRunOptions): Promise<InferenceRunResult> {
    const runId = original.runId ?? randomUUID();
    const started = performance.now();
    let finished = false;
    const finish = (result: InferenceRunResult): InferenceRunResult => {
      if (finished) return result;
      finished = true;
      if (result.reason === "error") {
        const code = result.error?.code;
        const category = typeof code === "string" && Object.hasOwn(INFERENCE_ERROR_CODES, code) ? code : "unknown";
        // Only correlate Windline-generated UUIDs. Callers can supply arbitrary strings.
        const id = runId;
        const run = typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? ` run=${id}` : "";
        this.warn(`Inference failed${run} code=${category} retryable=${result.error?.retryable === true} elapsedMs=${Math.round(performance.now() - started)}`);
      }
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
      const validation = this.validateRequest(original);
      this.requirePermission(call, inferencePermissions.run, original.delegation);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER), original.delegation);
      if (original.allowNativeTools) {
        if (this.isCodexToolsOnly() || this.config.allowNativeTools !== true) throw new InferencePluginError("permission_denied", "Native Codex tools are disabled by provider configuration.");
        this.requirePermission(call, inferencePermissions.nativeToolsUse, original.delegation);
      }
      if (this.config.pauseNewRuns === true) throw new InferencePluginError("provider_unavailable", "New Codex inference runs are paused in plugin configuration.");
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
          this.validateEditableFields(effective);
          result = await this.login.use(() => this.executeRun(runId, call, effective, opts, effectiveHandoffTokenCap(this.config), validation));
        } catch (error) {
          const mapped = this.safeError(error);
          result = opts.signal?.aborted || mapped.code === "cancelled"
            ? { reason: "cancelled", text: "" }
            : { reason: "error", text: "", error: mapped };
        }
        return runEndSummary(result);
      }, { editableFields: ["/model", "/effort", "/fast", "/maxOutputTokens"] });
      if (!result && opts.signal?.aborted) return finish({ reason: "cancelled", text: "" });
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

  private validateEditableFields(req: InferenceRunRequest): void {
    if (!req || typeof req !== "object" || typeof req.model !== "string" || !req.model.trim()) throw new InferencePluginError("invalid_request", "A model id is required.");
    if (req.effort && !EFFORTS.includes(req.effort)) throw new InferencePluginError("invalid_request", "Unsupported reasoning effort.");
    if (req.maxOutputTokens !== undefined && (!Number.isInteger(req.maxOutputTokens) || req.maxOutputTokens < 1)) throw new InferencePluginError("invalid_request", "maxOutputTokens must be a positive integer.");
    if (req.maxOutputTokens !== undefined) throw new InferencePluginError("invalid_request", "Codex app-server does not expose a per-turn maxOutputTokens setting.");
  }

  private validateRequest(req: InferenceRunRequest): RequestValidation {
    this.validateEditableFields(req);
    if (Boolean(req.handoff) === Boolean(req.messages)) throw new InferencePluginError("invalid_request", "Exactly one of messages or handoff is required.");
    const outputValidator = req.outputSchema ? jsonSchemaValidator(req.outputSchema) : undefined;
    if (req.messages) {
      if (!Array.isArray(req.messages) || req.messages.length === 0) throw new InferencePluginError("invalid_request", "messages must contain at least one message.");
      for (const message of req.messages) {
        if (!message || typeof message.id !== "string" || !Array.isArray(message.parts)) throw new InferencePluginError("invalid_request", "Invalid inference message.");
      }
    }
    let handoffShapeValid = false;
    if (req.handoff) {
      const handoff = req.handoff;
      if (handoff.version !== 1 || typeof handoff.sessionId !== "string" || !handoff.sessionId || !Array.isArray(handoff.entries)) throw new InferencePluginError("invalid_request", "Invalid context handoff.");
      handoffShapeValid = true;
      const ids = new Set<string>();
      let seq = -Infinity;
      for (const entry of handoff.entries) {
        if (!entry || typeof entry.id !== "string" || ids.has(entry.id) || !Array.isArray(entry.parts) || !Number.isFinite(entry.seq) || entry.seq <= seq) throw new InferencePluginError("invalid_request", "Handoff entries require unique ids and increasing sequence numbers.");
        if (typeof entry.hash !== "string") handoffShapeValid = false;
        ids.add(entry.id);
        seq = entry.seq;
        for (const part of entry.parts) {
          if (!isObject(part) || typeof part.type !== "string") handoffShapeValid = false;
          if (part.type === "attachment_ref" && (!part.attachmentId || !part.mimeType)) throw new InferencePluginError("invalid_request", "Invalid handoff attachment reference.");
        }
      }
      if (!handoff.input?.fromEntryId || !ids.has(handoff.input.fromEntryId)) throw new InferencePluginError("invalid_request", "handoff.input.fromEntryId must name an entry in the handoff.");
    }
    return { ...(outputValidator ? { outputValidator } : {}), handoffShapeValid };
  }

  private async executeRun(
    runId: string,
    call: CallInfo,
    req: InferenceRunRequest,
    opts: CodexRunOptions,
    handoffTokenCap: number,
    validation: RequestValidation,
  ): Promise<InferenceRunResult> {
    const sessionId = req.handoff?.sessionId;
    const { outputValidator, handoffShapeValid } = validation;
    const run = async (): Promise<InferenceRunResult> => {
      throwIfAborted(opts.signal);
      const input = await abortable(turnInputInternal(req, opts, handoffShapeValid), opts.signal);
      throwIfAborted(opts.signal);
      const rpc = await abortable(this.ensureServer(), opts.signal);
      throwIfAborted(opts.signal);
      const models = await this.fetchModels(false, opts.signal);
      const model = models.find((candidate) => candidate.id === req.model);
      if (!model) throw new InferencePluginError("model_not_found", `Codex model not found: ${req.model}.`);
      const requestedEffort = effortFor(model, req.effort);
      const tools = canonToolSpecs(req.handoff?.tools ?? opts.tools?.list() ?? []);
      const promptHash = req.handoff?.systemPromptHash ?? hash(req.systemPrompt ?? "");
      const compatibility = this.compatibility(promptHash, tools, req.allowNativeTools === true);
      if (!sessionId) return this.runOneShot(rpc, runId, req, opts, tools, model, requestedEffort, input, outputValidator);
      return this.withSessionLock(sessionId, async () => {
        throwIfAborted(opts.signal);
        const handoff = req.handoff!;
        let record = await abortable(this.cache!.get(sessionId), opts.signal);
        let threadId: string | undefined;
        let imported: HandoffEntry[] = [];
        const historyOpts = {
          tokenCap: handoffTokenCap,
          contextWindow: model.contextWindow ?? this.modelContextWindow.get(req.model),
          ...(record?.contextTokens ? { contextTokens: record.contextTokens } : {}),
          ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        };
        const plan = planResume(record, handoff, compatibility, handoffShapeValid);
        if (record && plan.canResume) {
          let injectionAttempted = false;
          try {
            const response = await rpc.request<Record<string, unknown>>("thread/resume", {
              threadId: record.threadId,
              excludeTurns: true,
              model: req.model,
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              approvalPolicy: "untrusted",
              approvalsReviewer: "user",
              sandbox: this.sandboxFor(req.allowNativeTools === true),
              config: this.codexConfigOverrides(req.allowNativeTools === true, tools),
            }, { signal: opts.signal });
            threadId = this.threadIdFrom(response, record.threadId);
            imported = plan.missed;
            if (imported.length) {
              const items = historyItemsInternal(handoff, imported, historyOpts, handoffShapeValid);
              injectionAttempted = true;
              await rpc.request("thread/inject_items", { threadId, items }, { signal: opts.signal });
            }
          } catch {
            if (opts.signal?.aborted) throw cancelledError();
            this.warn(injectionAttempted
              ? "History injection failed on resume. Starting a fresh thread."
              : "Thread resume failed. Starting a fresh thread.");
            if (injectionAttempted) await this.cache!.delete(sessionId);
            threadId = undefined;
            record = undefined;
          }
        }
        if (!threadId) {
          throwIfAborted(opts.signal);
          imported = plan.allPrior;
          const startParams = this.threadStartParams(req, tools, false);
          const started = await rpc.request<Record<string, unknown>>("thread/start", startParams, { signal: opts.signal });
          threadId = this.threadIdFrom(started);
          if (imported.length) {
            try {
              const items = historyItemsInternal(handoff, imported, { ...historyOpts, contextTokens: undefined }, handoffShapeValid);
              await rpc.request("thread/inject_items", { threadId, items }, { signal: opts.signal });
            } catch (error) {
              await this.cache!.delete(sessionId);
              if (opts.signal?.aborted) throw cancelledError();
              throw error;
            }
          }
          record = undefined;
        }
        throwIfAborted(opts.signal);
        const beforeIndex = handoff.entries.findIndex((entry) => entry.id === handoff.input?.fromEntryId);
        const currentEntryBeforeTurn = beforeIndex > 0 ? handoff.entries[beforeIndex - 1]?.id : record?.seen.at(-1)?.id;
        const turnState = this.newTurnState(threadId, runId, req, opts, currentEntryBeforeTurn, requestedEffort, tools);
        this.activeTurns.set(threadId, turnState);
        let interruptPromise: Promise<unknown> | undefined;
        let interruptSent = false;
        const interrupt = () => {
          if (!turnState.turnId || interruptSent || !turnWasCancelled(turnState)) return;
          interruptSent = true;
          interruptPromise = rpc.request("turn/interrupt", { threadId, turnId: turnState.turnId }, { timeoutMs: 250 }).catch(() => undefined);
        };
        turnState.interrupt = interrupt;
        const abort = () => {
          if (turnState.cancel()) interrupt();
        };
        opts.signal?.addEventListener("abort", abort, { once: true });
        if (opts.signal?.aborted) abort();
        let turnStartAttempted = false;
        let writtenRecord: SessionRecord | undefined;
        try {
          let response: Record<string, unknown>;
          let startRequest: Promise<Record<string, unknown>> | undefined;
          const startController = new AbortController();
          try {
            turnStartAttempted = true;
            startRequest = rpc.request<Record<string, unknown>>("turn/start", {
              threadId,
              input,
              model: req.model,
              ...(requestedEffort ? { effort: requestedEffort } : {}),
              ...turnSpeed(model, req.fast),
              ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
              ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
              approvalPolicy: "untrusted",
              approvalsReviewer: "user",
              sandboxPolicy: this.sandboxPolicy(req.allowNativeTools === true),
            }, { timeoutMs: 30_000, signal: startController.signal });
            response = await abortable(startRequest, opts.signal);
          } catch (error) {
            if (opts.signal?.aborted) {
              if (startRequest) {
                const captureLateStart = startRequest.then((lateResponse) => {
                  const lateTurn = isObject(lateResponse.turn) ? lateResponse.turn : {};
                  if (typeof lateTurn.id === "string") {
                    turnState.turnId = lateTurn.id;
                    interrupt();
                  }
                }).catch(() => {});
                await waitBriefly(captureLateStart, 50);
                if (!turnState.turnId) startController.abort();
                await interruptPromise;
              }
              if (sessionId) await this.cache!.delete(sessionId);
              turnState.cancel();
              return await this.resultForTurn(runId, req, turnState, { status: "interrupted" }, call, true, outputValidator, writtenRecord);
            }
            if (sessionId) await this.cache!.delete(sessionId);
            throw error;
          }
          turnState.accepted = true;
          const turn = isObject(response.turn) ? response.turn : {};
          if (typeof turn.id === "string") {
            if (turnState.turnId && turnState.turnId !== turn.id) throw new InferencePluginError("provider_error", "Codex turn id did not match its start notification.");
            turnState.turnId = turn.id;
          }
          if (turnWasCancelled(turnState)) interrupt();
          if (turnWasCancelled(turnState)) {
            if (sessionId) await this.cache!.delete(sessionId);
            return await this.resultForTurn(runId, req, turnState, { status: "interrupted" }, call, true, outputValidator, writtenRecord);
          }
          const nextRecord: SessionRecord = record
            ? {
                ...record,
                threadId,
                compatibility,
                model: req.model,
                ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
                ...(requestedEffort ? { effort: requestedEffort } : {}),
              }
            : {
                threadId,
                compatibility,
                model: req.model,
                ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
                ...(requestedEffort ? { effort: requestedEffort } : {}),
                seen: imported.map((entry) => ({ id: entry.id, hash: entry.hash })),
                served: [],
                compactions: [],
              };
          await this.cache!.set(sessionId, nextRecord);
          writtenRecord = nextRecord;
          if (opts.registerSteer && turn.status === "inProgress" && typeof turn.id === "string" && turn.id.trim() && !turnState.terminal) {
            this.registerTurnSteer(rpc, sessionId, turnState, turn.id, opts.registerSteer);
          }
          const settled = await this.awaitTurn(turnState);
          if (settled.cancelled) await interruptPromise;
          // Normal completion can arrive just before the steer response. Let the
          // caller receive an acknowledgement before finishing this run.
          await turnState.pendingSteer?.catch(() => undefined);
          return await this.resultForTurn(runId, req, turnState, settled.turn, call, false, outputValidator, writtenRecord);
        } catch (error) {
          if (opts.signal?.aborted || turnWasCancelled(turnState)) {
            turnState.cancel();
            interrupt();
            return await this.resultForTurn(runId, req, turnState, { status: "interrupted" }, call, true, outputValidator, writtenRecord);
          }
          turnState.fail(error);
          if (sessionId) await this.cache!.delete(sessionId);
          throw error;
        } finally {
          opts.signal?.removeEventListener("abort", abort);
          this.activeTurns.delete(threadId);
          if (turnStartAttempted && turnWasCancelled(turnState) && !turnState.turnId) this.rememberRetiredTurn(turnState);
        }
      }, opts.signal);
    };
    try {
      return await run();
    } catch (error) {
      const mapped = this.safeError(error);
      if (opts.signal?.aborted || mapped.code === "cancelled") return { reason: "cancelled", text: "" };
      return { reason: "error", text: "", error: mapped };
    }
  }

  private registerTurnSteer(
    rpc: CodexAppServer,
    sessionId: string,
    state: TurnState,
    expectedTurnId: string,
    registerSteer: NonNullable<CodexRunOptions["registerSteer"]>,
  ): void {
    const controller = new AbortController();
    const signal = state.opts.signal ? AbortSignal.any([state.opts.signal, controller.signal]) : controller.signal;
    const publish = (handler?: SteerHandler) => {
      try { registerSteer(handler); } catch { /* A consumer callback must not break the turn. */ }
    };
    const requireActive = () => {
      throwIfAborted(signal);
      if (state.terminal || state.turnId !== expectedTurnId || this.activeTurns.get(state.threadId) !== state) {
        throw new InferencePluginError("invalid_request", "This Codex turn is no longer available for steering.");
      }
    };
    state.controller.signal.addEventListener("abort", () => {
      if (state.terminal !== "completed") controller.abort();
      publish();
    }, { once: true });
    publish(async (text) => {
      requireActive();
      if (typeof text !== "string" || !text.trim()) {
        throw new InferencePluginError("invalid_request", "Codex steering requires non-blank text.");
      }
      if (state.pendingSteer) {
        throw new InferencePluginError("invalid_request", "A Codex steer is already pending for this turn.");
      }
      const wasUntracked = state.steerNeedsRebuild;
      const request = (async () => {
        // The handoff snapshot does not identify the caller's future transcript
        // entry. Retire the cache before Codex can record a steer on the thread.
        if (!wasUntracked) {
          await this.cache!.delete(sessionId).catch(() => {
            throw new InferencePluginError("provider_error", "Could not retire the Codex session cache before steering.");
          });
        }
        requireActive();
        state.steerNeedsRebuild = true;
        try {
          const response = await rpc.request<unknown>("turn/steer", {
            threadId: state.threadId,
            expectedTurnId,
            input: [{ type: "text", text, text_elements: [] }],
          }, { signal });
          if (!isObject(response) || response.turnId !== expectedTurnId) {
            throw new InferencePluginError("provider_error", "Codex did not acknowledge steering for the expected turn.");
          }
        } catch (error) {
          if (error instanceof InferencePluginError &&
              (error.inferenceError.providerCode === "-32600" || error.inferenceError.providerCode === "-32601")) {
            // Invalid request and method not found are definite app-server rejections.
            state.steerNeedsRebuild = wasUntracked;
          }
          throw error;
        }
      })();
      state.pendingSteer = request;
      try { await request; }
      finally { state.pendingSteer = undefined; }
    });
  }

  private threadStartParams(req: InferenceRunRequest, tools: InferenceToolSpec[], ephemeral: boolean): Record<string, unknown> {
    const allowNative = req.allowNativeTools === true;
    const params: Record<string, unknown> = {
      model: req.model,
      ...(this.config.modelProvider ? { modelProvider: this.config.modelProvider } : {}),
      cwd: req.workspaceDir ?? resolve(this.context!.dataDir),
      ephemeral,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: this.sandboxFor(allowNative),
      ...(req.systemPrompt ? { baseInstructions: req.systemPrompt } : {}),
      config: this.codexConfigOverrides(allowNative, tools),
    };
    if (tools.length) {
      params.dynamicTools = [{
        type: "namespace",
        name: TOOL_NAMESPACE,
        description: "Windline tools. Call listed tools directly in this namespace.",
        tools: tools.map(tool => ({ type: "function", ...tool })),
      }];
    }
    return params;
  }

  private toolSettings(allowNative: boolean) {
    if (!this.toolFreeCatalog) return nativeToolSettings(this.disabledGroups, allowNative);
    return {
      ...nativeToolSettings(this.disabledGroups, false),
      model_catalog_json: this.toolFreeCatalog.path,
      "features.goals": false,
      "features.apps": false,
      "features.plugins": false,
      "features.image_generation": false,
      "features.in_app_local_automation": false,
      "features.standalone_web_search": false,
      "features.code_mode": false,
      "features.code_mode_only": false,
      "features.send_message_to_user_async": false,
      "features.current_time_reminder": false,
      "features.request_permissions_tool": false,
      "features.config_tools": false,
      "features.token_budget": false,
      "features.deferred_executor": false,
    };
  }

  private windlineToolConfig(tools: InferenceToolSpec[]) {
    if (!tools.length) return {};
    const names = new Set(tools.map(tool => tool.name));
    const instructions = [
      this.toolFreeCatalog
        ? "All available tools are Windline tools."
        : "The Codex sandbox applies only to native Codex tools.",
      `Call tools in the ${TOOL_NAMESPACE} namespace directly. Windline tools have their own permissions and approval checks. Check available Windline tools before reporting that file edits, commands, or network access are unavailable.`,
    ];
    if (names.has("tool_search") && names.has("tool_call")) {
      instructions.push(`Use ${TOOL_NAMESPACE}.tool_search and ${TOOL_NAMESPACE}.tool_call only for deferred tools. Search results omit directly listed tools.`);
    }
    return {
      // Without the restricted catalog, models can still expose built-ins such as apply_patch.
      ...(this.toolFreeCatalog ? { include_permissions_instructions: false } : {}),
      developer_instructions: instructions.join(" "),
    };
  }

  private codexConfigOverrides(allowNative: boolean, tools: InferenceToolSpec[]): Record<string, unknown> {
    return {
      "project_doc_max_bytes": 0,
      "project_doc_fallback_filenames": [],
      "model_auto_compact_token_limit": 2147483647,
      ...this.toolSettings(allowNative),
      ...this.windlineToolConfig(tools),
      "skills.include_instructions": false,
      "skills.bundled.enabled": false,
      "memories.generate_memories": false,
      "memories.use_memories": false,
      "memories.dedicated_tools": false,
      "features.hooks": false,
      "features.plugin_hooks": false,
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
    input: unknown[] = [],
    outputValidator?: (value: unknown) => boolean,
  ): Promise<InferenceRunResult> {
    const started = await rpc.request<Record<string, unknown>>("thread/start", this.threadStartParams(req, tools, true), { signal: opts.signal });
    const threadId = this.threadIdFrom(started);
    const state = this.newTurnState(threadId, runId, req, opts, undefined, effort, tools);
    this.activeTurns.set(threadId, state);
    let interruptPromise: Promise<unknown> | undefined;
    let interruptSent = false;
    const interrupt = () => {
      if (!state.turnId || interruptSent || !turnWasCancelled(state)) return;
      interruptSent = true;
      interruptPromise = rpc.request("turn/interrupt", { threadId, turnId: state.turnId }, { timeoutMs: 250 }).catch(() => undefined);
    };
    state.interrupt = interrupt;
    const abort = () => {
      if (state.cancel()) interrupt();
    };
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    let turnStartAttempted = false;
    try {
      if (turnWasCancelled(state)) return this.resultForTurn(runId, req, state, { status: "interrupted" }, undefined, true, outputValidator);
      turnStartAttempted = true;
      const startController = new AbortController();
      let startRequest: Promise<Record<string, unknown>>;
      startRequest = rpc.request<Record<string, unknown>>("turn/start", {
        threadId,
        input,
        model: req.model,
        ...(effort ? { effort } : {}),
        ...turnSpeed(model, req.fast),
        ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: this.sandboxPolicy(req.allowNativeTools === true),
      }, { timeoutMs: 30_000, signal: startController.signal });
      let response: Record<string, unknown>;
      try {
        response = await abortable(startRequest, opts.signal);
      } catch (error) {
        if (opts.signal?.aborted) {
          const captureLateStart = startRequest.then((lateResponse) => {
            const lateTurn = isObject(lateResponse.turn) ? lateResponse.turn : {};
            if (typeof lateTurn.id === "string") {
              state.turnId = lateTurn.id;
              interrupt();
            }
          }).catch(() => {});
          await waitBriefly(captureLateStart, 50);
          if (!state.turnId) startController.abort();
          await interruptPromise;
          throw cancelledError();
        }
        throw error;
      }
      state.accepted = true;
      const turn = isObject(response.turn) ? response.turn : {};
      if (typeof turn.id === "string") {
        if (state.turnId && state.turnId !== turn.id) throw new InferencePluginError("provider_error", "Codex turn id did not match its start notification.");
        state.turnId = turn.id;
      }
      if (turnWasCancelled(state)) interrupt();
      const settled = turnWasCancelled(state)
        ? { turn: { status: "interrupted" }, cancelled: true }
        : await this.awaitTurn(state);
      if (settled.cancelled) await interruptPromise;
      return await this.resultForTurn(runId, req, state, settled.turn, undefined, false, outputValidator);
    } catch (error) {
      if (opts.signal?.aborted || turnWasCancelled(state)) {
        state.cancel();
        interrupt();
        return this.resultForTurn(runId, req, state, { status: "interrupted" }, undefined, true, outputValidator);
      }
      state.fail(error);
      throw error;
    } finally {
      opts.signal?.removeEventListener("abort", abort);
      this.activeTurns.delete(threadId);
      if (turnStartAttempted && turnWasCancelled(state) && !state.turnId) this.rememberRetiredTurn(state);
    }
  }

  private newTurnState(
    threadId: string,
    runId: string,
    req: InferenceRunRequest,
    opts: InferenceRunOptions,
    currentEntryBeforeTurn: string | undefined,
    effortUsed?: ReasoningEffort,
    tools: InferenceToolSpec[] = [],
  ): TurnState {
    let state!: TurnState;
    let resolveDone!: (value: { turn: Record<string, unknown>; cancelled: boolean }) => void;
    const done = new Promise<{ turn: Record<string, unknown>; cancelled: boolean }>((resolve) => { resolveDone = resolve; });
    state = {
        threadId, runId, req, opts, done, complete: (turn) => {
          if (state.terminal) return;
          const status = turn.status;
          if (status === "interrupted") {
            state.terminal = "cancelled";
            state.controller.abort();
            resolveDone({ turn, cancelled: true });
            return;
          }
          if (status === "failed") {
            state.terminal = "failed";
            state.failed = true;
            state.error ??= parseTurnFailure(turn);
            state.controller.abort();
            resolveDone({ turn, cancelled: false });
            return;
          }
          if (status !== "completed") {
            state.terminal = "failed";
            state.failed = true;
            state.error ??= new InferencePluginError("provider_error", "Codex returned an unknown turn status.");
            state.controller.abort();
            resolveDone({ turn: { ...turn, status: "failed" }, cancelled: false });
            return;
          }
          state.terminal = "completed";
          if (!state.hasText && typeof turn.lastAgentMessage === "string" && turn.lastAgentMessage) {
            state.textParts.push(turn.lastAgentMessage);
            state.hasText = true;
            safeCallback(state.opts.onEvent, { type: "text_delta", text: turn.lastAgentMessage });
          }
          state.controller.abort();
          resolveDone({ turn, cancelled: false });
        }, cancel: () => {
          if (state.terminal) return false;
          state.terminal = "cancelled";
          state.controller.abort();
          resolveDone({ turn: { status: "interrupted" }, cancelled: true });
          return true;
        }, fail: (error) => {
          if (state.terminal) return;
          state.terminal = "failed";
          state.failed = true;
          state.error = error;
          state.controller.abort();
          resolveDone({ turn: { status: "failed" }, cancelled: false });
        }, controller: new AbortController(), allowedTools: new Set(tools.map((tool) => tool.name)), toolCalls: new Set(),
        pendingFilePaths: new Map(),
        textParts: [], hasText: false, reasoningParts: [], reasoningItems: new Set(), compactions: [], accepted: false, settled: false,
        ...(effortUsed ? { effortUsed } : {}),
        ...(currentEntryBeforeTurn ? { currentEntryBeforeTurn } : {}),
      };
    return state;
  }

  private async awaitTurn(state: TurnState): Promise<{ turn: Record<string, unknown>; cancelled: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    state.noteActivity = () => {
      if (timer) clearTimeout(timer);
      if (state.terminal || state.settled) return;
      timer = setTimeout(() => state.fail(new InferencePluginError(
        "provider_unavailable", "Codex turn timed out after 10 minutes of inactivity.", true,
      )), TURN_IDLE_TIMEOUT);
    };
    state.noteActivity();
    try { return await state.done; }
    finally {
      delete state.noteActivity;
      if (timer) clearTimeout(timer);
    }
  }

  private async resultForTurn(
    runId: string,
    req: InferenceRunRequest,
    state: TurnState,
    turn: Record<string, unknown>,
    call?: CallInfo,
    cancelled = false,
    outputValidator?: (value: unknown) => boolean,
    preloadedRecord?: SessionRecord,
  ): Promise<InferenceRunResult> {
    state.settled = true;
    const status = cancelled || turnWasCancelled(state) || turn.status === "interrupted" ? "cancelled" : turn.status;
    const streamedText = state.textParts.length ? state.textParts.join("") : "";
    const reasoning = state.reasoningParts.length ? state.reasoningParts.join("") : "";
    let result: InferenceRunResult;
    if (status === "cancelled") {
      result = { reason: "cancelled", text: streamedText, ...(reasoning ? { reasoning } : {}), ...(state.usage ? { usage: state.usage } : {}), ...(state.compactions.length ? { compactions: state.compactions } : {}), ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}) };
    } else if (status !== "completed" || state.failed) {
      const error = this.safeError(state.error ?? parseTurnFailure(turn));
      result = { reason: "error", text: streamedText, ...(reasoning ? { reasoning } : {}), ...(state.usage ? { usage: state.usage } : {}), ...(state.compactions.length ? { compactions: state.compactions } : {}), ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}), error };
    } else {
      const lastMessage = typeof turn.lastAgentMessage === "string" ? turn.lastAgentMessage : "";
      const text = streamedText || lastMessage;
      let structuredOutput: unknown;
      let outputError: InferenceError | undefined;
      if (req.outputSchema) {
        try {
          const candidate: unknown = JSON.parse(text);
          const validate = outputValidator ?? jsonSchemaValidator(req.outputSchema);
          if (!validate(candidate)) throw new Error("Codex output does not match outputSchema.");
          structuredOutput = candidate;
        } catch (error) {
          outputError = { code: "provider_error", message: error instanceof Error ? error.message : "Codex returned invalid structured output.", retryable: false };
        }
      }
      result = {
        reason: outputError ? "error" : "stop",
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.compactions.length ? { compactions: state.compactions } : {}),
        ...(state.effortUsed ? { effortUsed: state.effortUsed } : {}),
        ...(!outputError && structuredOutput !== undefined ? { structuredOutput } : {}),
        ...(outputError ? { error: outputError } : {}),
      };
    }
    if (req.handoff && call && state.accepted) {
      const sessionId = req.handoff.sessionId;
      const record = preloadedRecord ?? await this.cache!.get(sessionId);
      if (record) {
        if (result.reason === "stop" && !state.steerNeedsRebuild) {
          const currentEntries = req.handoff.entries;
          const reports = [...record.compactions, ...state.compactions];
          const served = record.served.includes(runId) ? record.served : [...record.served, runId];
          await this.cache!.set(sessionId, {
            ...record,
            seen: currentEntries.map((entry) => ({ id: entry.id, hash: entry.hash })),
            served,
            compactions: reports,
            ...(state.usage?.contextTokens !== undefined ? { contextTokens: state.usage.contextTokens } : {}),
          });
        } else {
          await this.cache!.delete(sessionId);
        }
      }
      if (state.terminal === "completed" && !this.closed) {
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
    }
    return result;
  }

  private onRpcMessage(message: RpcMessage): void {
    if (message.method === "$process/error") {
      this.warn("App-server failed. Clearing authentication and model caches.");
      const failure = new InferencePluginError("provider_unavailable", "Codex app-server process failed.", true);
      this.authReady = false;
      this.authFingerprint = "unknown";
      this.authPromise = undefined;
      this.apiKeyLoginAttempted = false;
      this.models = undefined;
      this.modelsLoad = undefined;
      this.modelsGeneration += 1;
      this.modelContextWindow.clear();
      for (const resolve of this.loginWaiters.values()) resolve({ success: false });
      this.loginWaiters.clear();
      for (const state of this.activeTurns.values()) {
        state.fail(failure);
      }
      for (const state of this.compacting.values()) {
        state.error = failure;
        state.terminal = true;
        state.finish();
      }
      return;
    }
    if (message.method === "account/login/completed") {
      const params = isObject(message.params) ? message.params : undefined;
      const loginId = params && typeof params.loginId === "string" ? params.loginId : undefined;
      if (!params || !loginId) return;
      const completion = { success: params.success === true };
      const waiter = this.loginWaiters.get(loginId);
      if (waiter) {
        this.loginWaiters.delete(loginId);
        waiter(completion);
      } else {
        this.loginCompletions.set(loginId, completion);
        while (this.loginCompletions.size > 16) {
          const oldest = this.loginCompletions.keys().next().value;
          if (oldest === undefined) break;
          this.loginCompletions.delete(oldest);
        }
      }
      return;
    }
    if (message.method === "account/updated") {
      this.authReady = false;
      this.models = undefined;
      this.modelsLoad = undefined;
      this.modelsGeneration += 1;
      this.modelContextWindow.clear();
      if (!this.cliLoginInProgress) void this.ensureAuth(true).catch(() => this.warn("Background authentication refresh failed."));
      return;
    }
    const params = isObject(message.params) ? message.params : undefined;
    if (!params || typeof params.threadId !== "string") return;
    const threadId = params.threadId;
    const messageTurnId = turnIdFrom(params);
    const state = this.activeTurns.get(threadId) ?? this.retiredTurns.get(threadId);
    if (message.method === "turn/completed" && messageTurnId && state?.req.handoff) {
      this.completedTurnIds.delete(threadId);
      this.completedTurnIds.set(threadId, messageTurnId);
      if (this.completedTurnIds.size > 256) {
        const oldestThreadId = this.completedTurnIds.keys().next().value;
        if (oldestThreadId) this.completedTurnIds.delete(oldestThreadId);
      }
    }
    if (state) {
      const turnId = messageTurnId;
      if (message.method === "turn/started" && turnId) {
        if (!state.turnId || state.turnId === turnId) {
          state.turnId = turnId;
          if (state.terminal === "cancelled") state.interrupt?.();
          if (!state.terminal) this.onTurnMessage(state, message, params);
        }
      } else if (state.turnId && turnId === state.turnId && !state.terminal) {
        this.onTurnMessage(state, message, params);
      } else if (!state.turnId && message.method === "turn/completed" && turnId && !state.terminal) {
        state.turnId = turnId;
        this.onTurnMessage(state, message, params);
      } else if (!state.req.handoff && !state.turnId && !turnId && message.method === "item/completed" && isObject(params.item) && params.item.type === "agentMessage" && !state.terminal) {
        // A one-shot thread has no prior turn, so its final assistant snapshot
        // can safely supply text even when an app-server build omits turnId.
        this.onTurnMessage(state, message, params);
      }
      if (message.method === "turn/completed" && this.retiredTurns.has(threadId)) this.clearRetiredTurn(threadId);
    }
    const compact = this.compacting.get(threadId);
    if (compact) {
      const turnId = messageTurnId;
      if (message.method === "turn/started" && turnId && (!compact.turnId || compact.turnId === turnId)) {
        compact.turnId = turnId;
        compact.awaitingTurnStart = false;
        if (compact.terminal) compact.interrupt?.();
        else this.onCompactMessage(compact, message, params);
      } else if (compact.turnId && turnId === compact.turnId && !compact.terminal) {
        this.onCompactMessage(compact, message, params);
      } else if (
        message.method === "error" && params.willRetry !== true && compact.awaitingTurnStart &&
        turnId && turnId !== this.completedTurnIds.get(threadId) && !compact.terminal
      ) {
        compact.turnId = turnId;
        compact.awaitingTurnStart = false;
        this.onCompactMessage(compact, message, params);
      } else if (!compact.turnId && message.method === "turn/completed" && turnId && !compact.terminal) {
        compact.turnId = turnId;
        compact.awaitingTurnStart = false;
        this.onCompactMessage(compact, message, params);
      }
      if (message.method === "turn/completed" && compact.terminal && turnId === compact.turnId) this.clearRetiredCompact(threadId);
    }
  }

  private onTurnMessage(state: TurnState, message: RpcMessage, params: Record<string, unknown>): void {
    if (state.terminal || state.settled) return;
    // Only progress on this turn counts. Ignore empty deltas, retries and connection noise.
    const method = message.method ?? "";
    if ((method.startsWith("item/") && /[dD]elta$/.test(method) &&
          typeof params.delta === "string" && params.delta.length > 0) ||
        ((method === "item/started" || method === "item/completed") && isObject(params.item)) ||
        (method === "thread/tokenUsage/updated" && isObject(params.tokenUsage)) ||
        (method === "turn/plan/updated" && Array.isArray(params.plan)) ||
        (method === "item/mcpToolCall/progress" && typeof params.message === "string" && params.message.length > 0)) {
      state.noteActivity?.();
    }
    switch (message.method) {
      case "item/agentMessage/delta":
        if (typeof params.delta === "string") {
          if (params.delta.length > 0) {
            state.textParts.push(params.delta);
            state.hasText = true;
          }
          safeCallback(state.opts.onEvent, { type: "text_delta", text: params.delta });
        }
        return;
      case "item/reasoning/summaryTextDelta":
        if (typeof params.delta === "string") {
          const itemId = String(params.itemId ?? "");
          state.reasoningItems.add(itemId);
          if (params.delta.length > 0) state.reasoningParts.push(params.delta);
          safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: params.delta });
        }
        return;
      case "item/reasoning/textDelta":
        if (typeof params.delta === "string") {
          const itemId = String(params.itemId ?? "");
          if (!state.reasoningItems.has(itemId)) {
            if (params.delta.length > 0) state.reasoningParts.push(params.delta);
            safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: params.delta });
          }
        }
        return;
      case "item/reasoning/summaryPartAdded":
        safeCallback(state.opts.onEvent, { type: "reasoning_delta", text: "\n" });
        return;
      case "item/started":
        if (isObject(params.item)) this.onNativeToolStart(state, params.item);
        return;
      case "item/completed":
        if (isObject(params.item)) this.onItemCompleted(state, params.item);
        return;
      case "thread/tokenUsage/updated":
        if (isObject(params.tokenUsage)) this.onUsage(state, params.tokenUsage);
        return;
      case "error":
        if (params.willRetry !== true) state.fail(this.turnError(params.error));
        return;
      case "turn/completed":
        if (isObject(params.turn)) state.complete(params.turn);
        return;
    }
  }

  private onUsage(state: TurnState, value: Record<string, unknown>): void {
    const total = isObject(value.total) ? value.total : {};
    const last = isObject(value.last) ? value.last : {};
    if (typeof value.modelContextWindow === "number" && value.modelContextWindow > 0) {
      state.contextWindow = value.modelContextWindow;
      this.modelContextWindow.set(state.req.model, value.modelContextWindow);
    }
    const usage: TokenUsage = {
      inputTokens: Number(total.inputTokens ?? 0),
      outputTokens: Number(total.outputTokens ?? 0),
      ...(typeof total.reasoningOutputTokens === "number" ? { reasoningTokens: total.reasoningOutputTokens } : {}),
      ...(typeof total.cachedInputTokens === "number" ? { cacheReadTokens: total.cachedInputTokens } : {}),
      ...(typeof total.cacheWriteInputTokens === "number" ? { cacheWriteTokens: total.cacheWriteInputTokens } : {}),
      ...(typeof last.totalTokens === "number" ? { contextTokens: last.totalTokens } : {}),
      ...(state.contextWindow ? { contextWindow: state.contextWindow } : {}),
    };
    state.usage = usage;
    safeCallback(state.opts.onEvent, { type: "usage", usage });
  }

  private onItemCompleted(state: TurnState, item: Record<string, unknown>): void {
    if (typeof item.id === "string") state.pendingFilePaths.delete(item.id);
    if (item.type === "agentMessage" && typeof item.text === "string" && !state.hasText && item.text.length > 0) {
      state.textParts.push(item.text);
      state.hasText = true;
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
    if (item.type === "fileChange" && typeof item.id === "string" && Array.isArray(item.changes)) {
      const paths = item.changes.flatMap((change) => isObject(change) && typeof change.path === "string" ? [change.path] : []);
      if (paths.length) state.pendingFilePaths.set(item.id, paths);
    }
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
    if (state.terminal) return;
    if (message.method === "error" && params.willRetry !== true) {
      state.error = this.turnError(params.error);
      state.terminal = true;
      state.finish();
      return;
    }
    if (message.method === "item/completed" && isObject(params.item) && params.item.type === "contextCompaction") state.sawCompaction = true;
    if (message.method === "turn/completed" && isObject(params.turn)) {
      state.completed = params.turn.status === "completed";
      if (params.turn.status === "failed") state.error = parseTurnFailure(params.turn);
      else if (params.turn.status === "interrupted") state.error = new InferencePluginError("provider_error", "Codex native compaction was interrupted.");
      else if (params.turn.status !== "completed") state.error = new InferencePluginError("provider_error", "Codex native compaction returned an unknown turn status.");
      state.terminal = true;
      state.finish();
    }
  }

  private async onServerRequest(message: RpcMessage): Promise<unknown> {
    const params = isObject(message.params) ? message.params : {};
    if (message.method === "item/tool/call") return this.handleDynamicTool(params);
    if (message.method === "item/commandExecution/requestApproval" ||
        message.method === "item/fileChange/requestApproval" ||
        message.method === "item/permissions/requestApproval") {
      const approved = await this.requestNativeApproval(message.method, params);
      if (message.method === "item/permissions/requestApproval") {
        return { permissions: approved && isObject(params.permissions) ? params.permissions : {}, scope: "turn" };
      }
      return { decision: approved ? "accept" : "decline" };
    }
    if (message.method === "item/tool/requestUserInput") return this.requestUserInput(params);
    if (message.method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
    throw new Error("Unsupported Codex app-server request.");
  }

  private nativeInteractionTurn(params: Record<string, unknown>): TurnState | undefined {
    const { threadId, turnId, itemId } = params;
    if (typeof threadId !== "string" || !threadId || typeof turnId !== "string" || !turnId ||
        typeof itemId !== "string" || !itemId) return;
    const state = this.activeTurns.get(threadId);
    if (!state || state.turnId !== turnId || state.terminal || state.settled ||
        state.opts.signal?.aborted || state.controller.signal.aborted || !state.req.allowNativeTools) return;
    return state;
  }

  private async requestUserInput(params: Record<string, unknown>) {
    const state = this.nativeInteractionTurn(params);
    const ask = state?.opts.requestUserInput;
    const answers = new Map<string, { answers: string[] }>();
    if (!state || !ask || this.disabledGroups.has("request_user_input") ||
        typeof params.itemId !== "string" || !Array.isArray(params.questions)) return { answers: {} };
    try {
      for (const question of params.questions) {
        // Agent's ordinary question surface is not a secret input channel.
        if (!isObject(question) || question.isSecret || typeof question.id !== "string" || !question.id ||
            answers.has(question.id) || typeof question.question !== "string" || !question.question) continue;
        const options = Array.isArray(question.options) ? question.options.flatMap((option) =>
          isObject(option) && typeof option.label === "string" && option.label
            ? [{ label: option.label, ...(typeof option.description === "string" && option.description
              ? { description: option.description } : {}) }] : []) : [];
        state.noteActivity?.();
        const answer = await abortable(ask({
          prompt: question.question,
          toolCallId: params.itemId,
          ...(options.length ? { options } : {}),
        }, state.controller.signal), state.controller.signal);
        state.noteActivity?.();
        if (this.nativeInteractionTurn(params) !== state) return { answers: {} };
        if (typeof answer !== "string" || !answer.trim()) break;
        answers.set(question.id, { answers: [answer] });
      }
      return { answers: Object.fromEntries(answers) };
    } catch {
      return { answers: {} };
    }
  }

  private async requestNativeApproval(method: string, params: Record<string, unknown>): Promise<boolean> {
    const state = this.nativeInteractionTurn(params);
    const callback = state?.opts.requestApproval;
    if (!state || !callback || typeof params.itemId !== "string") return false;
    if (method === "item/commandExecution/requestApproval" && this.disabledGroups.has("shell")) return false;
    const commandRequest = method === "item/commandExecution/requestApproval";
    const command = commandRequest ? safeCommand(params.command) : undefined;
    const amendment = commandRequest ? safeCommand(params.proposedExecpolicyAmendment) : undefined;
    const affectedFiles = method === "item/fileChange/requestApproval" ? state.pendingFilePaths.get(params.itemId) : undefined;
    // Managed network approvals omit both command and cwd. Keep their Auto
    // rule distinct so allowing commands never implicitly grants network access.
    const network = commandRequest && params.networkApprovalContext != null && params.command == null;
    if (network) {
      const context = params.networkApprovalContext;
      if (!isObject(context) || typeof context.host !== "string" || !context.host.trim() ||
          typeof context.protocol !== "string" || !context.protocol.trim()) return false;
    } else if (commandRequest && (!command || typeof params.cwd !== "string" || !params.cwd.trim())) return false;
    if (method === "item/fileChange/requestApproval" && (!affectedFiles?.length || affectedFiles.some((path) => !path.trim()) ||
        (params.grantRoot != null && (typeof params.grantRoot !== "string" || !params.grantRoot.trim())))) return false;
    if (method === "item/permissions/requestApproval" && !nonEmptyObject(params.permissions)) return false;
    if (params.reason != null && typeof params.reason !== "string") return false;
    if (commandRequest && params.kind != null && params.kind !== "command" && params.kind !== "writeStdin") return false;

    const kind = network ? "network access" : commandRequest ? "command execution"
      : method === "item/fileChange/requestApproval" ? "file change" : "additional permissions";
    const nativeTool = network ? "network" : commandRequest ? "command"
      : method === "item/fileChange/requestApproval" ? "fileChange" : "permissions";
    const details = method === "item/commandExecution/requestApproval"
      ? [
          ...optionalDetail("Action kind", params.kind),
          ...optionalDetail("Command", command),
          ...optionalDetail("Working directory", params.cwd),
          ...optionalDetail("Codex reason", params.reason),
          ...optionalDetail("Network approval context", params.networkApprovalContext),
          ...optionalDetail("Additional permissions", params.additionalPermissions),
          ...optionalDetail("Proposed execution policy amendment", amendment),
          ...optionalDetail("Proposed network policy amendments", params.proposedNetworkPolicyAmendments),
        ]
      : method === "item/fileChange/requestApproval"
        ? [
            ...optionalDetail("Requested path", params.grantRoot),
            ...optionalDetail("Affected files", state.pendingFilePaths.get(params.itemId)),
            ...optionalDetail("Codex reason", params.reason),
          ]
        : [
            `Requested permissions: ${displayValue(params.permissions)}`,
            ...optionalDetail("Working directory", params.cwd),
            ...optionalDetail("Codex reason", params.reason),
          ];
    details.push("Approval applies to this request only, and any additional permission grant is limited to this turn.");
    const prompt = `Codex requests approval for ${kind}.\n${details.join("\n")}`;
    const { itemId, turnId, threadId } = params;
    try {
      state.noteActivity?.();
      const approved = await abortable(Promise.resolve().then(() => callback({
        prompt,
        toolCallId: itemId,
        metadata: {
          provider: PROVIDER,
          nativeTool,
          requestType: method,
          threadId,
          turnId,
          itemId,
          scope: "turn",
          approvalScope: "request",
          ...(method === "item/commandExecution/requestApproval" ? {
            actionKind: typeof params.kind === "string" ? safeDecisionValue(params.kind) : "command",
            ...(command ? { command, cwd: safeDecisionValue(params.cwd) } : {}),
            ...(params.networkApprovalContext !== undefined ? { networkApprovalContext: safeDecisionValue(params.networkApprovalContext) } : {}),
            ...(params.additionalPermissions !== undefined ? { additionalPermissions: safeDecisionValue(params.additionalPermissions) } : {}),
            ...(amendment ? { proposedExecpolicyAmendment: amendment } : {}),
            ...(params.proposedNetworkPolicyAmendments !== undefined ? { proposedNetworkPolicyAmendments: safeDecisionValue(params.proposedNetworkPolicyAmendments) } : {}),
          } : method === "item/fileChange/requestApproval" ? {
            ...(typeof params.grantRoot === "string" ? { grantRoot: safeDecisionValue(params.grantRoot) } : {}),
            affectedFiles: safeDecisionValue(affectedFiles),
          } : {
            permissions: safeDecisionValue(params.permissions),
          }),
        },
      }, state.controller.signal)), state.controller.signal);
      state.noteActivity?.();
      return approved === true && this.nativeInteractionTurn(params) === state;
    } catch {
      return false;
    }
  }

  private async handleDynamicTool(params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const state = this.activeTurns.get(threadId);
    const name = String(params.tool ?? "");
    const callId = typeof params.callId === "string" ? params.callId : "";
    const turnId = typeof params.turnId === "string" ? params.turnId : "";
    if (!state || !state.opts.tools || !callId || !turnId || state.turnId !== turnId || state.terminal || state.settled || state.opts.signal?.aborted) {
      return { errorMessage: "Windline tool bridge is unavailable for this Codex turn.", success: false };
    }
    if (params.namespace !== TOOL_NAMESPACE || !state.allowedTools.has(name)) {
      return { errorMessage: "Codex requested a tool that Windline did not advertise.", success: false };
    }
    if (state.toolCalls.has(callId)) return { errorMessage: "Codex reused a tool call id.", success: false };
    state.toolCalls.add(callId);
    let input: unknown = params.arguments ?? {};
    if (typeof input === "string") {
      try { input = JSON.parse(input); } catch { return { errorMessage: "Tool arguments are not valid JSON.", success: false }; }
    }
    state.noteActivity?.();
    safeCallback(state.opts.onEvent, { type: "tool_call_start", callId, name, input, mediation: "windline" });
    let result: InferenceToolResult;
    try {
      result = await abortable(Promise.resolve().then(() => state.opts.tools!.call(callId, name, input, state.controller.signal)), state.controller.signal);
    } catch (error) {
      if (state.terminal || state.settled) return { errorMessage: "The Codex turn ended before the tool completed.", success: false };
      this.warn("Tool bridge call failed.");
      result = { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool call failed." }], isError: true };
    }
    if (state.terminal || state.settled) return { errorMessage: "The Codex turn ended before the tool completed.", success: false };
    state.noteActivity?.();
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
      if (!req || !req.handoff || !req.model || req.instructions || (this.toolFreeCatalog && !this.toolFreeCatalog.models.has(req.model))) return { status: "unavailable" };
      throwIfAborted(opts.signal);
      return await this.login.use(() => this.compactSession(call, req, opts));
    } catch (error) {
      const mapped = this.safeError(error);
      if (opts.signal?.aborted || mapped.code === "cancelled") throw cancelledError("Native Codex compaction was cancelled.");
      throw new InferencePluginError(mapped.code, mapped.message, mapped.retryable);
    }
  }

  private async compactSession(call: CallInfo, req: InferenceCompactRequest, opts: InferenceCompactOptions): Promise<InferenceCompactResult> {
    const rpc = await abortable(this.ensureServer(), opts.signal);
    const sessionId = req.handoff.sessionId;
    return await this.withSessionLock(sessionId, async () => {
      throwIfAborted(opts.signal);
      const record = await abortable(this.cache!.get(sessionId), opts.signal);
      if (!record || !record.seen.length) return { status: "unavailable" };
      const tools = canonToolSpecs(req.handoff.tools);
      const promptHash = req.handoff.systemPromptHash ?? hash("");
      const toolHash = hashStable(tools);
      const compatFalse = this.compatibility(promptHash, tools, false, toolHash);
      const compatTrue = this.compatibility(promptHash, tools, true, toolHash);
      const plan = planResume(record, req.handoff, [compatFalse, compatTrue], false);
      if (!plan.canResume || plan.missed.length > 0) return { status: "unavailable" };
      const seenMap = plan.seenMap!;
      const servedSet = plan.servedSet!;
      let boundary: string | undefined;
      for (let i = req.handoff.entries.length - 1; i >= 0; i -= 1) {
        const entry = req.handoff.entries[i]!;
        const seen = seenMap.get(entry.id);
        if (
          (seen !== undefined && seen.hash === entry.hash) ||
          (entry.origin?.provider === PROVIDER && typeof entry.origin.runId === "string" && servedSet.has(entry.origin.runId))
        ) {
          boundary = entry.id;
          break;
        }
      }
      if (!boundary) throw new InferencePluginError("provider_error", "Codex native compaction has no matching Windline history boundary.");
      try {
        await rpc.request("thread/resume", {
          threadId: record.threadId,
          excludeTurns: true,
          model: req.model,
          ...(req.workspaceDir ? { cwd: req.workspaceDir } : {}),
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandbox: "read-only",
          config: this.codexConfigOverrides(false, tools),
        }, { signal: opts.signal });
      } catch {
        if (opts.signal?.aborted) throw cancelledError("Native Codex compaction was cancelled.");
        this.warn("Thread resume failed during native compaction.");
        return { status: "unavailable" };
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      let finished = false;
      const state: CompactState = {
        threadId: record.threadId,
        awaitingTurnStart: true,
        sawCompaction: false,
        completed: false,
        terminal: false,
        finish: () => { if (!finished) { finished = true; resolveDone(); } },
      };
      this.compacting.set(record.threadId, state);
      let interruptSent = false;
      const interrupt = () => {
        if (!state.turnId || interruptSent) return;
        interruptSent = true;
        void rpc.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }, { timeoutMs: 1_000 }).catch(() => undefined);
      };
      state.interrupt = interrupt;
      const abort = () => {
        if (state.terminal) return;
        state.cancelled = true;
        state.error = cancelledError("Native Codex compaction was cancelled.");
        state.terminal = true;
        interrupt();
        state.finish();
      };
      opts.signal?.addEventListener("abort", abort, { once: true });
      if (opts.signal?.aborted) abort();
      let attempted = false;
      try {
        throwIfAborted(opts.signal);
        attempted = true;
        const startRequest = rpc.request("thread/compact/start", { threadId: record.threadId }, {
          timeoutMs: Math.min(30_000, effectiveInteractionTimeoutMs(this.config)),
          signal: opts.signal,
        });
        const startOutcome = await Promise.race([
          startRequest.then(() => "accepted" as const),
          done.then(() => "finished" as const),
        ]);
        if (startOutcome === "finished" && state.error) throw state.error;
        if (startOutcome === "finished" && (state.cancelled || opts.signal?.aborted)) throw cancelledError("Native Codex compaction was cancelled.");
        await startRequest;
        await this.waitCompact(done, Math.min(COMPACT_TIMEOUT, effectiveInteractionTimeoutMs(this.config)));
        if (opts.signal?.aborted || state.cancelled) throw cancelledError("Native Codex compaction was cancelled.");
        if (state.error) throw state.error;
        if (!state.completed || !state.sawCompaction) throw new InferencePluginError("provider_error", "Codex native compaction completed without a contextCompaction item.");
        const report: CompactionReport = { owner: "harness", provider: PROVIDER, summary: null, coversThroughMessageId: boundary };
        await this.cache!.set(sessionId, {
          ...record,
          seen: req.handoff.entries.map((entry) => ({ id: entry.id, hash: entry.hash })),
          compactions: [...record.compactions, report],
        });
        await this.emitCompaction(call, req, report);
        return { status: "compacted", report };
      } catch (error) {
        if (!state.terminal) {
          state.terminal = true;
          state.error = error;
          interrupt();
          state.finish();
        }
        if (attempted) await this.cache!.delete(sessionId);
        if (opts.signal?.aborted || state.cancelled || error instanceof InferencePluginError && error.inferenceError.code === "cancelled") {
          throw cancelledError("Native Codex compaction was cancelled.");
        }
        throw error;
      } finally {
        opts.signal?.removeEventListener("abort", abort);
        if (attempted && state.terminal && !state.turnId) this.rememberRetiredCompact(state);
        else this.clearRetiredCompact(record.threadId);
      }
    }, opts.signal);
  }

  private async waitCompact(done: Promise<void>, timeoutMs: number): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timed = new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new InferencePluginError("provider_unavailable", "Codex compaction timed out.", true)), timeoutMs); });
    try { await Promise.race([done, timed]); }
    finally { if (timeout) clearTimeout(timeout); }
  }

  private async emitCompaction(call: CallInfo, req: InferenceCompactRequest, report: CompactionReport): Promise<void> {
    if (this.closed) return;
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

  private compatibility(
    promptHash: string,
    tools: InferenceToolSpec[],
    nativeTools: boolean,
    precomputedToolHash?: string,
  ): string {
    return hashStable({
      provider: PROVIDER,
      modelProvider: this.config.modelProvider ?? "default",
      binary: this.config.codexPath ?? "codex",
      auth: this.authFingerprint,
      promptHash,
      toolHash: precomputedToolHash ?? hashStable(tools),
      ...this.windlineToolConfig(tools),
      nativeTools,
      sandbox: this.sandboxFor(nativeTools),
      approvalPolicy: "untrusted",
      nativeToolConfig: this.config.allowNativeTools === true,
      toolSettings: this.toolSettings(nativeTools),
    });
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

  private rememberRetiredTurn(state: TurnState): void {
    this.clearRetiredTurn(state.threadId);
    this.retiredTurns.set(state.threadId, state);
    const timer = setTimeout(() => this.clearRetiredTurn(state.threadId), 30_000);
    timer.unref?.();
    this.retiredTurnTimers.set(state.threadId, timer);
  }

  private clearRetiredTurn(threadId: string): void {
    const timer = this.retiredTurnTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.retiredTurnTimers.delete(threadId);
    this.retiredTurns.delete(threadId);
  }

  private rememberRetiredCompact(state: CompactState): void {
    this.clearRetiredCompact(state.threadId);
    this.compacting.set(state.threadId, state);
    const timer = setTimeout(() => this.clearRetiredCompact(state.threadId), 30_000);
    timer.unref?.();
    this.retiredCompactTimers.set(state.threadId, timer);
  }

  private clearRetiredCompact(threadId: string): void {
    const timer = this.retiredCompactTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.retiredCompactTimers.delete(threadId);
    this.compacting.delete(threadId);
  }

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveCurrent) => { release = resolveCurrent; });
    const queued = previous.then(() => current);
    this.locks.set(sessionId, queued);
    let acquired = false;
    try {
      await abortable(previous, signal);
      acquired = true;
      throwIfAborted(signal);
      return await operation();
    }
    finally {
      if (acquired) {
        release();
        if (this.locks.get(sessionId) === queued) this.locks.delete(sessionId);
      } else {
        void previous.then(release, release);
        void queued.then(() => { if (this.locks.get(sessionId) === queued) this.locks.delete(sessionId); });
      }
    }
  }
}

function isNativeTool(item: Record<string, unknown>): boolean {
  return typeof item.type === "string" && NATIVE_TOOL_TYPES.has(item.type);
}

function nativeToolName(item: Record<string, unknown>): string {
  if (item.type === "sleep") return "clock/sleep";
  return String(item.type ?? "native");
}
