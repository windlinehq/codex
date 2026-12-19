import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { access, chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, basename } from "node:path";
import { expect, it } from "bun:test";
import type { PluginContext } from "@windline/sdk";
import { WindlineCodex } from "../src/codex.js";

const DUMMY_API_KEY = "windline-offline-fixture-key-never-log";
const cliPath = process.env.WINDLINE_CODEX_CLI ?? process.env.PATH?.split(delimiter)
  .map((directory) => join(directory, process.platform === "win32" ? "codex.exe" : "codex"))
  .find((candidate) => existsSync(candidate)) ?? "";

type RpcRecord = Record<string, unknown> & { direction: string; method?: string };

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local Responses API did not bind a TCP port.");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function wrapperSource(options: { cliPath: string; tracePath: string; apiUrl: string }): string {
  const configOverrides = [
    'model_provider="windline-local"',
    'model_providers.windline-local.name="Windline offline fixture"',
    `model_providers.windline-local.base_url=${JSON.stringify(`${options.apiUrl}/v1`)}`,
    'model_providers.windline-local.wire_api="responses"',
    "model_providers.windline-local.requires_openai_auth=true",
    "model_providers.windline-local.request_max_retries=0",
    "model_providers.windline-local.stream_max_retries=0",
    "check_for_update_on_startup=false",
    "features.responses_websockets=false",
    "analytics.enabled=false",
  ];
  return `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const cliPath = ${JSON.stringify(options.cliPath)};
const tracePath = ${JSON.stringify(options.tracePath)};
const configOverrides = ${JSON.stringify(configOverrides)}.flatMap((value) => ["-c", value]);
const child = spawn(cliPath, [...process.argv.slice(2), ...configOverrides], {
  cwd: process.cwd(),
  env: { ...process.env, CODEX_DISABLE_TELEMETRY: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

const requestMethods = new Map();
function safeRecord(direction, message) {
  if (!message || typeof message !== "object") return { direction, malformed: true };
  if (direction === "client") {
    const method = typeof message.method === "string" ? message.method : "";
    if (message.id !== undefined && method) requestMethods.set(message.id, method);
    if (method === "account/login/start") {
      return { direction, method, params: {
        type: message.params?.type,
        apiKeyPresent: typeof message.params?.apiKey === "string",
      } };
    }
    return { direction, method: method || undefined };
  }

  const method = requestMethods.get(message.id);
  if (method === "account/read" && message.result && typeof message.result === "object") {
    const result = message.result;
    const account = result.account && typeof result.account === "object" ? result.account : undefined;
    return {
      direction,
      method,
      result: {
        accountPresent: Boolean(account),
        ...(typeof account?.type === "string" ? { accountType: account.type } : {}),
        ...(typeof result.requiresOpenaiAuth === "boolean" ? { requiresOpenaiAuth: result.requiresOpenaiAuth } : {}),
      },
    };
  }
  if (method === "account/login/start") {
    return {
      direction,
      method,
      ...(message.error ? { errorCode: message.error.code ?? null } : { succeeded: message.result !== undefined }),
    };
  }
  return { direction, method: method || (typeof message.method === "string" ? message.method : undefined) };
}

function recordLines(direction) {
  let pending = "";
  const record = (chunk) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        appendFileSync(tracePath, JSON.stringify(safeRecord(direction, JSON.parse(line))) + "\\n");
      } catch {
        appendFileSync(tracePath, JSON.stringify({ direction, malformed: true }) + "\\n");
      }
    }
  };
  record.flush = () => {
    if (!pending.trim()) return;
    try {
      appendFileSync(tracePath, JSON.stringify(safeRecord(direction, JSON.parse(pending))) + "\\n");
    } catch {
      appendFileSync(tracePath, JSON.stringify({ direction, malformed: true }) + "\\n");
    }
    pending = "";
  };
  return record;
}

const credentials = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "AZURE_OPENAI_API_KEY"];
appendFileSync(tracePath, JSON.stringify({
  direction: "meta",
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  codexHome: process.env.CODEX_HOME,
  credentialEnvPresent: credentials.filter((name) => Object.hasOwn(process.env, name)),
}) + "\\n");

const recordClient = recordLines("client");
const recordServer = recordLines("server");
process.stdin.on("data", recordClient);
child.stdout.on("data", recordServer);
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  process.stderr.write(String(error) + "\\n");
  process.exitCode = 1;
});
child.on("close", (code, signal) => {
  recordClient.flush();
  recordServer.flush();
  process.exitCode = code ?? (signal ? 1 : 0);
});
`;
}

async function filesBelow(directory: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await filesBelow(path));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

const liveTest = cliPath ? it : it.skip;

liveTest("provisions a dummy API key through the installed CLI without model calls or persistence", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-live-auth-"));
  const dataDir = join(root, "plugin-data");
  const tracePath = join(root, "app-server-safe.ndjson");
  const wrapperPath = join(root, "codex-app-server-wrapper.mjs");
  const localRequests: Array<{ method: string; path: string }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    localRequests.push({ method: request.method ?? "", path: request.url ?? "" });
    request.resume();
    response.writeHead(503, { "content-type": "text/plain" });
    response.end("The auth regression test does not run model requests.");
  });

  let plugin: WindlineCodex | undefined;
  await writeFile(tracePath, "");
  try {
    const apiUrl = await listen(server);
    await writeFile(wrapperPath, wrapperSource({ cliPath, tracePath, apiUrl }));
    await chmod(wrapperPath, 0o700);
    await access(wrapperPath);

    const context = {
      name: "windline-codex-live-auth-test",
      dataDir,
      missingWantedScopes: [],
      config: { get: () => ({ codexPath: wrapperPath, apiKey: DUMMY_API_KEY, interactionTimeoutMs: 30_000 }) },
      scopes: {
        providers() { return []; },
        async call() { throw new Error("The live auth fixture must not read host secrets."); },
        as() { return this; },
      },
      permissions: { check: () => ({ allowed: true }) },
      tokens: {},
      log() {},
      scope() { return {}; },
      async emit() { return { cancelled: false, cancels: [], errors: [] }; },
    } as unknown as PluginContext;
    plugin = await WindlineCodex.open(context);

    // Use the plugin's auth setup directly so this test stops after account/read.
    await (plugin as unknown as { ensureServer(): Promise<unknown> }).ensureServer();

    const records = (await readFile(tracePath, "utf8")).split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as RpcRecord);
    const meta = records.find((record) => record.direction === "meta");
    const processHome = join(dataDir, "sessions", "process-home");
    const codexHome = join(dataDir, "sessions", "codex-home");
    expect(meta).toMatchObject({
      home: processHome,
      userProfile: processHome,
      codexHome,
      credentialEnvPresent: [],
    });

    const loginRequests = records.filter((record) => record.direction === "client" && record.method === "account/login/start");
    expect(loginRequests).toEqual([{
      direction: "client",
      method: "account/login/start",
      params: { type: "apiKey", apiKeyPresent: true },
    }]);
    expect(records).toContainEqual(expect.objectContaining({
      direction: "server",
      method: "account/login/start",
      succeeded: true,
    }));
    expect(records).toContainEqual(expect.objectContaining({
      direction: "server",
      method: "account/read",
      result: expect.objectContaining({ accountPresent: true, accountType: "apiKey", requiresOpenaiAuth: true }),
    }));
    expect(records.some((record) => record.method === "model/list" || record.method === "turn/start" || record.method === "thread/start")).toBe(false);

    const config = await readFile(join(codexHome, "config.toml"), "utf8");
    expect(config).toContain('cli_auth_credentials_store = "ephemeral"');
    const persistedFiles = await filesBelow(dataDir);
    expect(persistedFiles.map((path) => basename(path))).not.toContain("auth.json");
    for (const path of persistedFiles) {
      expect((await readFile(path)).includes(Buffer.from(DUMMY_API_KEY))).toBe(false);
    }
    expect(JSON.stringify(records)).not.toContain(DUMMY_API_KEY);
    expect(localRequests).toEqual([]);
  } finally {
    await plugin?.close();
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
