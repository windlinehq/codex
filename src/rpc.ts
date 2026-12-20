import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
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
  private cleanupStdout?: () => void;
  private readonly retiring = new Set<Promise<void>>();
  private readonly listeners = new Set<(message: RpcMessage) => void>();
  private listenerSnapshot: ReadonlyArray<(message: RpcMessage) => void> = [];
  private readonly serverRequestListeners = new Set<(message: RpcMessage) => Promise<unknown> | unknown>();
  private lastServerRequestListener?: (message: RpcMessage) => Promise<unknown> | unknown;

  constructor(
    private readonly codexPath: string,
    private readonly codexHome: string,
    private readonly processHome: string,
    private readonly cwd: string,
    private readonly interactionTimeoutMs = 60_000,
    private readonly overrides: Record<string, string | boolean> = {},
  ) {}

  onMessage(listener: (message: RpcMessage) => void): () => void {
    this.listeners.add(listener);
    this.listenerSnapshot = [...this.listeners];
    return () => {
      if (this.listeners.delete(listener)) {
        this.listenerSnapshot = [...this.listeners];
      }
    };
  }

  onServerRequest(listener: (message: RpcMessage) => Promise<unknown> | unknown): () => void {
    this.serverRequestListeners.add(listener);
    this.lastServerRequestListener = listener;
    return () => {
      if (this.serverRequestListeners.delete(listener)) {
        let last: ((message: RpcMessage) => Promise<unknown> | unknown) | undefined;
        for (const item of this.serverRequestListeners) last = item;
        this.lastServerRequestListener = last;
      }
    };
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
    await Promise.all(this.retiring);
    this.failure = undefined;
    const allowedEnv: Record<string, string> = {};
    for (const key of ["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot", "WINDIR", "LANG", "LC_ALL"]) {
      const value = process.env[key];
      if (value) allowedEnv[key] = value;
    }
    allowedEnv.HOME = this.processHome;
    allowedEnv.USERPROFILE = this.processHome;
    allowedEnv.CODEX_HOME = this.codexHome;
    let child: ChildProcessWithoutNullStreams;
    try {
      const config = Object.entries(this.overrides).flatMap(([key, value]) =>
        key.startsWith("features.") && value === false ? ["--disable", key.slice("features.".length)] : ["-c", `${key}=${JSON.stringify(value)}`]);
      child = spawn(this.codexPath, ["app-server", "--listen", "stdio://", ...config], {
        cwd: this.cwd,
        env: allowedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      throw new InferencePluginError("provider_unavailable", "Codex app-server could not be started.", true);
    }
    this.child = child;
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const onData = (chunk: Buffer | string) => {
      if (this.child !== child || this.failure) return;
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let start = 0;
      let newline = buffer.indexOf("\n", start);
      while (newline !== -1) {
        const end = newline > start && buffer.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
        this.readLine(buffer.slice(start, end), child);
        if (this.child !== child || this.failure) return;
        start = newline + 1;
        newline = buffer.indexOf("\n", start);
      }
      buffer = start === 0 ? buffer : buffer.slice(start);
    };
    const onEnd = () => {
      if (this.child !== child || this.failure) return;
      const tail = buffer + decoder.end();
      buffer = "";
      if (tail.length > 0) {
        const line = tail.charCodeAt(tail.length - 1) === 13 ? tail.slice(0, -1) : tail;
        if (line.length > 0) this.readLine(line, child);
      }
      if (this.child === child && !this.closing && !this.failure) {
        this.fail(new Error("Codex app-server closed its output stream."), child);
      }
    };
    const onClose = () => {
      if (this.child === child && !this.closing && !this.failure) {
        this.fail(new Error("Codex app-server closed its output stream."), child);
      }
    };
    child.stdout.on("data", onData);
    child.stdout.on("end", onEnd);
    child.stdout.on("close", onClose);
    const cleanupStdout = () => {
      child.stdout.off("data", onData);
      child.stdout.off("end", onEnd);
      child.stdout.off("close", onClose);
    };
    this.cleanupStdout = cleanupStdout;
    child.stderr.on("data", () => {});
    child.stdin.on("error", (error) => this.fail(error, child));
    child.stdin.on("close", () => this.fail(new Error("Codex app-server closed stdin."), child));
    child.on("error", (error) => this.fail(error, child));
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      if (!this.closing && !this.failure) {
        this.fail(new Error(`Codex app-server exited (${signal ?? code ?? "unknown"}).`), child);
      } else {
        this.child = undefined;
        this.cleanupStdout = undefined;
        this.initialized = false;
      }
      cleanupStdout();
    });
    try {
      await this.request("initialize", {
        clientInfo: { name: "windline-codex", title: "Windline Codex", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.notify("initialized");
      if (this.child !== child || this.failure) throw new InferencePluginError("provider_unavailable", "Codex app-server process failed.", true);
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
        reject(new InferencePluginError("cancelled", `Codex request was cancelled: ${method}.`));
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
    this.write(child, { id, method, params });
    return promise;
  }

  notify(method: string, params?: unknown): void {
    const child = this.child;
    if (!child || this.failure) return;
    const message = params === undefined ? { method } : { method, params };
    this.write(child, message);
  }

  async reply(id: string | number, result: unknown): Promise<void> {
    const child = this.child;
    if (child) this.write(child, { id, result });
  }

  async reject(id: string | number, code: number, message: string): Promise<void> {
    const child = this.child;
    if (child) this.write(child, { id, error: { code, message } });
  }

  async close(): Promise<void> {
    this.closing = true;
    const child = this.child;
    if (!child) {
      this.closing = false;
      return;
    }
    this.rejectPending(new InferencePluginError("cancelled", "Codex app-server was unloaded."));
    this.cleanupStdout?.();
    this.cleanupStdout = undefined;
    try { child.stdin.end(); } catch { /* The process may already have closed stdin. */ }
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
      setTimeout(resolve, 1_000).unref();
    });
    await exited;
    if (child.exitCode === null && child.signalCode === null) await this.retire(child);
    if (this.child === child) {
      this.child = undefined;
      this.cleanupStdout = undefined;
    }
    this.initialized = false;
    this.closing = false;
  }

  private write(child: ChildProcessWithoutNullStreams, message: Record<string, unknown>): void {
    if (this.child !== child || this.failure) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) this.fail(error, child);
      });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("Codex app-server stdin failed."), child);
    }
  }

  private readLine(line: string, child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child || this.failure) return;
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch {
      this.fail(new Error("Codex app-server returned invalid JSON."), child);
      return;
    }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const data = message.error.data as { reason?: unknown } | undefined;
        if (data?.reason === "serverShuttingDown") {
          pending.reject(new InferencePluginError("provider_unavailable", "Codex app-server is shutting down.", true));
          this.fail(new Error("Codex app-server is shutting down."), child);
          return;
        }
        pending.reject(new InferencePluginError("provider_error", "Codex app-server request failed.", false, String(message.error.code ?? "rpc_error")));
      } else pending.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      void this.handleServerRequest(message, child);
      return;
    }
    const snapshot = this.listenerSnapshot;
    for (let i = 0; i < snapshot.length; i += 1) {
      try { snapshot[i]!(message); } catch { /* Event handlers must not break the JSON-RPC reader. */ }
    }
  }

  private async handleServerRequest(message: RpcMessage, child: ChildProcessWithoutNullStreams): Promise<void> {
    const id = message.id!;
    try {
      const handler = this.lastServerRequestListener;
      const result = handler ? await handler(message) : undefined;
      if (this.child === child && !this.failure) this.write(child, { id, result: result ?? {} });
    } catch {
      if (this.child === child && !this.failure) this.write(child, { id, error: { code: -32603, message: "Request declined by Windline." } });
    }
  }

  private fail(error: Error, child = this.child): void {
    if (!child || this.child !== child || this.failure || this.closing) return;
    this.failure = error;
    this.child = undefined;
    this.cleanupStdout?.();
    this.cleanupStdout = undefined;
    this.initialized = false;
    this.rejectPending(new InferencePluginError("provider_unavailable", "Codex app-server process failed.", true));
    const snapshot = this.listenerSnapshot;
    for (let i = 0; i < snapshot.length; i += 1) {
      try { snapshot[i]!({ method: "$process/error" }); } catch { /* ignore */ }
    }
    const retirement = this.retire(child);
    this.retiring.add(retirement);
    void retirement.finally(() => this.retiring.delete(retirement));
  }

  private rejectPending(error: unknown): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private async retire(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try { child.kill("SIGTERM"); } catch { /* Continue to the forced-stop check. */ }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* The child may have exited during retirement. */ }
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    }
  }
}
