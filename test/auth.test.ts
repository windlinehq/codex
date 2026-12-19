import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginContext } from "@windline/sdk";
import { WindlineCodex } from "../src/codex.js";

const DUMMY_API_KEY = "fixture-only-key-never-log";
const active: Array<{ plugin: WindlineCodex; directory: string }> = [];

type TestScope = {
  getCapabilities(call: { caller: string }): Promise<Record<string, unknown>>;
  listModels(call: { caller: string }): Promise<Array<{ id: string }>>;
  run(call: { caller: string }, request: unknown, options?: unknown): Promise<Record<string, unknown>>;
};

afterEach(async () => {
  for (const { plugin, directory } of active.splice(0)) {
    await plugin.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function createPlugin(options: {
  config?: Record<string, unknown>;
  scenario?: Record<string, unknown>;
  secretValue?: string;
  providers?: string[];
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "windline-codex-auth-"));
  await writeFile(join(directory, "auth-scenario.json"), JSON.stringify(options.scenario ?? {}));
  const executable = join(directory, "fake-codex");
  const fixture = pathToFileURL(join(import.meta.dir, "fixtures/fake-auth-codex.mjs")).href;
  await writeFile(executable, `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
  await chmod(executable, 0o700);

  const secretReads = { count: 0, last: [] as unknown[] };
  const context = {
    name: "windline-codex",
    dataDir: directory,
    missingWantedScopes: [],
    config: { get: () => ({ codexPath: executable, interactionTimeoutMs: 500, ...options.config }) },
    scopes: {
      providers(ref: string) { return ref === "secret@1" ? options.providers ?? ["fixture-secret-provider"] : []; },
      async call(_ref: string, _provider: string, method: string, input: unknown) {
        if (method !== "get") throw new Error("Unexpected fixture scope method.");
        secretReads.count++;
        secretReads.last = [_provider, input];
        return { value: options.secretValue ?? DUMMY_API_KEY };
      },
      as() { return this; },
    },
    permissions: { check: () => ({ allowed: true }) },
    tokens: {},
    log() {},
    scope() { return {}; },
    async emit(ref: string, event: string, data: unknown, run?: (envelope: unknown) => unknown) {
      const result = run ? await run({ scope: ref, event, emitter: "windline-codex-test", data }) : undefined;
      return { cancelled: false, cancels: [], result, errors: [] };
    },
  } as unknown as PluginContext;
  const plugin = await WindlineCodex.open(context);
  active.push({ plugin, directory });
  return { plugin, scope: plugin.scope() as unknown as TestScope, directory, secretReads };
}

async function logEntries(directory: string): Promise<Array<{ direction: string; message: Record<string, any> }>> {
  const contents = await readFile(join(directory, "auth-rpc.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("Codex authentication and process isolation", () => {
  it("loads a configured secret lazily and logs in without putting the key in env, config, or logs", async () => {
    const { scope, directory, secretReads } = await createPlugin({ config: { apiKeySecret: "fixture-key-id" } });

    const capabilities = await scope.getCapabilities({ caller: "auth-test" });
    expect(capabilities).toMatchObject({ provider: "windline-codex", supportsStreaming: true });
    expect(secretReads.count).toBe(0);
    expect(await logEntries(directory)).toEqual([]);

    expect(await scope.listModels({ caller: "auth-test" })).toEqual([expect.objectContaining({ id: "gpt-fixture" })]);
    expect(secretReads.count).toBe(1);
    const entries = await logEntries(directory);
    const metadata = entries.find((entry) => entry.direction === "meta")?.message;
    expect(metadata).toMatchObject({
      codexHome: join(directory, "sessions", "codex-home"),
      home: join(directory, "sessions", "process-home"),
      userProfile: join(directory, "sessions", "process-home"),
      openAiApiKeyPresent: false,
    });
    const config = String(metadata?.codexConfig);
    expect(config).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(config).toContain("include_instructions = false");
    expect(config).toContain("generate_memories = false");
    expect(config).toContain("hooks = false");
    const login = entries.find((entry) => entry.direction === "client" && entry.message.method === "account/login/start");
    expect(login?.message.params).toEqual({ type: "apiKey", apiKeyPresent: true });
    expect(entries.map((entry) => JSON.stringify(entry)).join("\n")).not.toContain(DUMMY_API_KEY);
    expect(config).not.toContain(DUMMY_API_KEY);
  });

  it("resolves an API key environment variable on first use without passing it to the child", async () => {
    const variable = `WINDLINE_CODEX_FIXTURE_KEY_${process.pid}`;
    const previous = process.env[variable];
    process.env[variable] = DUMMY_API_KEY;
    try {
      const { scope, directory } = await createPlugin({ config: { apiKeyEnv: variable } });
      await scope.getCapabilities({ caller: "auth-test" });
      expect(await logEntries(directory)).toEqual([]);
      expect(await scope.listModels({ caller: "auth-test" })).toEqual([expect.objectContaining({ id: "gpt-fixture" })]);
      const entries = await logEntries(directory);
      expect(entries.find((entry) => entry.direction === "meta")?.message.openAiApiKeyPresent).toBe(false);
      expect(entries.find((entry) => entry.direction === "client" && entry.message.method === "account/login/start")?.message.params)
        .toEqual({ type: "apiKey", apiKeyPresent: true });
      expect(entries.map((entry) => JSON.stringify(entry)).join("\n")).not.toContain(DUMMY_API_KEY);
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });

  it("passes project, skill, memory, and hook isolation settings to a new thread", async () => {
    const { scope, directory } = await createPlugin();
    const workspace = join(directory, "workspace");
    await mkdir(join(workspace, ".codex"), { recursive: true });
    await writeFile(join(workspace, "AGENTS.md"), "Fixture project instructions must not be loaded.");
    await writeFile(join(workspace, ".codex", "config.toml"), "[features]\nhooks = true\n");

    const result = await scope.run({ caller: "auth-test" }, {
      model: "gpt-fixture",
      workspaceDir: workspace,
      messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    });
    expect(result).toMatchObject({ reason: "stop", text: "fixture result" });

    const threadStart = (await logEntries(directory)).find((entry) => entry.direction === "client" && entry.message.method === "thread/start")?.message;
    expect(threadStart?.params).toMatchObject({
      cwd: workspace,
      config: {
        project_doc_max_bytes: 0,
        project_doc_fallback_filenames: [],
        "skills.include_instructions": false,
        "skills.bundled.enabled": false,
        "memories.generate_memories": false,
        "memories.use_memories": false,
        "memories.dedicated_tools": false,
        "features.hooks": false,
        "features.plugin_hooks": false,
      },
    });
    const metadata = (await logEntries(directory)).find((entry) => entry.direction === "meta")?.message;
    expect(metadata?.home).toBe(join(directory, "sessions", "process-home"));
    expect(String(metadata?.codexConfig)).toContain("[skills.bundled]");
    expect(String(metadata?.codexConfig)).toContain("[memories]");
  });

  it("reauthenticates after a failed app-server process", async () => {
    const { scope, directory } = await createPlugin({
      config: { apiKey: DUMMY_API_KEY },
      scenario: { crashFirstModelList: true },
    });

    let firstError: unknown;
    try { await scope.listModels({ caller: "auth-test" }); } catch (error) { firstError = error; }
    expect(firstError).toMatchObject({ inferenceError: { code: "provider_unavailable", retryable: true } });

    expect(await scope.listModels({ caller: "auth-test" })).toEqual([expect.objectContaining({ id: "gpt-fixture" })]);
    const entries = await logEntries(directory);
    expect(entries.filter((entry) => entry.direction === "client" && entry.message.method === "account/login/start")).toHaveLength(2);
    expect(await readFile(join(directory, "auth-process-count"), "utf8")).toBe("2");
    expect(entries.map((entry) => JSON.stringify(entry)).join("\n")).not.toContain(DUMMY_API_KEY);
  });

  it("returns a generic login error without exposing a configured key", async () => {
    const { scope, directory } = await createPlugin({
      config: { apiKey: DUMMY_API_KEY },
      scenario: { failLogin: true },
    });

    let error: unknown;
    try { await scope.listModels({ caller: "auth-test" }); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ inferenceError: { code: "auth", message: "Codex API key authentication failed." } });
    expect(String((error as Error)?.message)).not.toContain(DUMMY_API_KEY);
    expect((await logEntries(directory)).map((entry) => JSON.stringify(entry)).join("\n")).not.toContain(DUMMY_API_KEY);
  });

  it("coalesces account updates emitted during API key login", async () => {
    const { scope, directory } = await createPlugin({
      config: { apiKey: DUMMY_API_KEY },
      scenario: { emitAccountUpdatedOnLogin: true },
    });

    expect(await scope.listModels({ caller: "auth-test" })).toEqual([expect.objectContaining({ id: "gpt-fixture" })]);
    const entries = await logEntries(directory);
    expect(entries.filter((entry) => entry.direction === "client" && entry.message.method === "account/login/start")).toHaveLength(1);
    expect(entries.filter((entry) => entry.direction === "client" && entry.message.method === "account/read")).toHaveLength(1);
  });

  it("hashes the ChatGPT user, email, and workspace identity", async () => {
    const identity = async (account: { userId: string; email: string; workspaceName: string }) => {
      const { plugin, scope } = await createPlugin({ scenario: {
        account: {
          userId: account.userId,
          account: { type: "chatgpt", email: account.email, workspaceName: account.workspaceName },
          requiresOpenaiAuth: false,
        },
      } });
      await scope.listModels({ caller: "auth-test" });
      return (plugin as unknown as { authFingerprint: string }).authFingerprint;
    };
    const base = { userId: "fixture-user-a", email: "a@example.test", workspaceName: "Workspace A" };
    const fingerprints = [
      await identity(base),
      await identity({ ...base, userId: "fixture-user-b" }),
      await identity({ ...base, email: "b@example.test" }),
      await identity({ ...base, workspaceName: "Workspace B" }),
    ];

    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    for (const fingerprint of fingerprints) expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprints.join("\n")).not.toContain("@example.test");
  });
});

it("resolves qualified and unqualified references without sending an ID to the wrong provider", async () => {
  for (const ref of ["secret:my-key", "secret:my-key:vault", "my-key"]) {
    const { scope, secretReads } = await createPlugin({
      config: { apiKeySecret: ref }, providers: ref.endsWith(":vault") ? ["other", "vault"] : ["vault"],
    });
    await scope.listModels({ caller: "auth-test" });
    expect(secretReads.last).toEqual(["vault", { id: "my-key" }]);
  }
  const { scope, secretReads } = await createPlugin({ config: { apiKeySecret: "secret:my-key:absent" } });
  await expect(scope.listModels({ caller: "auth-test" })).rejects.toThrow();
  expect(secretReads.count).toBe(0);
});
