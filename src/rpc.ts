import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { InferencePluginError } from "./errors.js";

export type RpcMessage = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type Pending = {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abort?: () => void;
};

export class CodexAppServer {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string | number, Pending>();
  private nextId = 1;
  private closing = false;
  private failure?: Error;
  private initialized = false;
  private startPromise?: Promise<void>;
  private lineReader?: ReturnType<typeof createInterface>;
  private readonly listeners = new Set<(message: RpcMessage) => void>();
  private readonly serverRequestListeners = new Set<(message: RpcMessage) => Promise<unknown> | unknown>();

  constructor(
    private readonly codexPath: string,
    private readonly codexHome: string,
    private readonly cwd: string,
    private readonly apiKey?: string,
    private readonly interactionTimeoutMs = 60_000,
  ) {}

  onMessage(listener: (message: RpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onServerRequest(listener: (message: RpcMessage) => Promise<unknown> | unknown): () => void {
    this.serverRequestListeners.add(listener);
    return () => this.serverRequestListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const startup = this.startProcess();
    this.startPromise = startup;
    try { await startup; }
    finally { if (this.startPromise === startup) this.startPromise = undefined; }
  }

  private async startProcess(): Promise<void> {
    if (this.child && !this.failure) return;
    if (this.closing) throw new InferencePluginError("provider_unavailable", "Codex app-server is shutting down.", true);
    this.failure = undefined;
    const allowedEnv: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "WINDIR", "LANG", "LC_ALL"]) {
      const value = process.env[key];
      if (value) allowedEnv[key] = value;
    }
    allowedEnv.CODEX_HOME = this.codexHome;
    if (this.apiKey) allowedEnv.OPENAI_API_KEY = this.apiKey;
    const child = spawn(this.codexPath, ["app-server", "--listen", "stdio://"], {
      cwd: this.cwd,
      env: allowedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.lineReader = createInterface({ input: child.stdout });
    this.lineReader.on("line", (line) => this.readLine(line));
    child.stderr.on("data", () => {});
    child.stdin.on("error", (error) => this.fail(error));
    child.on("error", (error) => this.fail(error));
    child.on("exit", (code, signal) => {
      if (!this.closing) this.fail(new Error(`Codex app-server exited (${signal ?? code ?? "unknown"}).`));
      this.lineReader?.close();
      this.child = undefined;
      this.initialized = false;
    });
    try {
      await this.request("initialize", {
        clientInfo: { name: "windline-codex", title: "Windline Codex", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.notify("initialized");
      this.initialized = true;
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  async request<T = unknown>(method: string, params: unknown = {}, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const child = this.child;
    if (!child || this.failure) throw new InferencePluginError("provider_unavailable", "Codex app-server is unavailable.", true);
    if (options.signal?.aborted) throw new InferencePluginError("cancelled", "The Codex request was cancelled.");
    if (method !== "initialize" && !this.initialized) throw new InferencePluginError("provider_unavailable", "Codex app-server has not initialized.", true);
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.interactionTimeoutMs;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new InferencePluginError("provider_unavailable", `Codex app-server request timed out: ${method}.`, true));
      }, timeoutMs);
      const abort = options.signal ? () => {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanup();
        reject(new InferencePluginError("cancelled", `Codex app-server request was cancelled: ${method}.`));
      } : undefined;
      const cleanup = () => options.signal?.removeEventListener("abort", abort!);
      if (abort) options.signal!.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); cleanup(); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); cleanup(); reject(error); },
        timer,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(abort ? { abort } : {}),
      });
    });
    try {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.reject(error);
      }
    }
    return promise;
  }

  notify(method: string, params?: unknown): void {
    const child = this.child;
    if (!child || this.failure) return;
    const message = params === undefined ? { method } : { method, params };
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async reply(id: string | number, result: unknown): Promise<void> {
    this.child?.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  async reject(id: string | number, code: number, message: string): Promise<void> {
    this.child?.stdin.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.closing = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new InferencePluginError("cancelled", "Codex app-server was unloaded."));
    }
    this.lineReader?.close();
    child.stdin.end();
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
      setTimeout(() => resolve(), 1_000).unref();
    });
    await exited;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    this.child = undefined;
    this.initialized = false;
    this.closing = false;
  }

  private readLine(line: string): void {
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch {
      this.fail(new Error("Codex app-server returned invalid JSON."));
      return;
    }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const code = message.error.code;
        const data = message.error.data as { reason?: unknown } | undefined;
        const text = data?.reason === "serverShuttingDown" ? "Codex app-server is shutting down." : (message.error.message ?? "Codex app-server request failed.");
        pending.reject(new InferencePluginError("provider_error", text, false, String(code ?? "rpc_error")));
      } else pending.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      void this.handleServerRequest(message);
      return;
    }
    for (const listener of [...this.listeners]) {
      try { listener(message); } catch { /* Event handlers must not break the JSON-RPC reader. */ }
    }
  }

  private async handleServerRequest(message: RpcMessage): Promise<void> {
    const id = message.id!;
    try {
      const handler = [...this.serverRequestListeners].at(-1);
      const result = handler ? await handler(message) : undefined;
      await this.reply(id, result ?? {});
    } catch {
      await this.reject(id, -32603, "Request declined by Windline.");
    }
  }

  private fail(error: Error): void {
    if (this.failure || this.closing) return;
    this.failure = error;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new InferencePluginError("provider_unavailable", "Codex app-server process failed.", true));
    }
    for (const listener of [...this.listeners]) {
      try { listener({ method: "$process/error", params: { message: error.message } }); } catch { /* ignore */ }
    }
  }
}
