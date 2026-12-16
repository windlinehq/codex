import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { callScope } from "./probe-state.js";

const repoRoot = resolve(import.meta.dir, "../..");
const agentRepo = resolve(repoRoot, "../agent");
const codexRepo = repoRoot;
const coreEntry = pathToFileURL(join(repoRoot, "../core/src/index.ts")).href;

type Scenario = Record<string, unknown>;
type PluginConfig = {
  allowNativeTools?: boolean;
  nativeSandbox?: "read-only" | "workspace-write";
  disabledTools?: string[];
  allowUnmediatedNativeTools?: boolean;
};

type CoreRuntime = {
  providers(ref: string): string[];
  plugins: Array<{ manifest: { name: string }; dataDir: string }>;
  permissions: {
    createUser(id: string): { id: string };
    attachPrincipal(principal: string, userId: string): void;
    grantUserPermission(userId: string, node: string): void;
  };
  tokens: {
    mint(input: { userId: string }): { token: string };
    signDelegation(input: { token: string; plugin: string; permissions?: string[] }): { delegation: string };
  };
  stop(): Promise<void>;
};

export type AgentHarness = {
  home: string;
  core: CoreRuntime;
  codexHome: string;
  readLog(): Promise<Array<{ direction: string; message: Record<string, any> }>>;
  requests(method?: string): Promise<Array<Record<string, any>>>;
  callAgent(method: string, ...args: unknown[]): Promise<any>;
  createDelegation(userId: string, permissions: string[]): string;
  setApprovalResponder(delegation: string, approved: boolean): Promise<void>;
  dispose(): Promise<void>;
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `"'"'"'`)}'`;
}

async function installPlugin(home: string, name: string, sourceRepo: string): Promise<void> {
  const destination = join(home, "plugins", name);
  await mkdir(destination, { recursive: true });
  await cp(join(sourceRepo, "windline.json"), join(destination, "windline.json"));
  await cp(join(sourceRepo, "src"), join(destination, "src"), { recursive: true });
  const configuredModules = join(sourceRepo, "node_modules");
  const fallbackModules = resolve(sourceRepo, "../core/node_modules");
  const dependencyModules = await access(configuredModules).then(() => configuredModules, () => fallbackModules);
  await symlink(dependencyModules, join(destination, "node_modules"), "dir");
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export async function createAgentHarness(options: {
  scenario?: Scenario;
  agentConfig?: Pick<PluginConfig, "allowUnmediatedNativeTools">;
  codexConfig?: Pick<PluginConfig, "allowNativeTools" | "nativeSandbox" | "disabledTools">;
} = {}): Promise<AgentHarness> {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-agent-test-"));
  const home = join(root, "home");
  const pluginHome = join(home, "plugins");
  const codexHome = join(home, "data", "windline-codex", "sessions", "codex-home");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "app-server.jsonl");
  const fakeCli = join(root, "fake-codex");
  await mkdir(pluginHome, { recursive: true });
  await installPlugin(home, "windline-codex", codexRepo);
  await installPlugin(home, "windline-agent", agentRepo);

  await writeFile(scenarioPath, JSON.stringify(options.scenario ?? {}));
  await writeFile(logPath, "");
  const fakeScript = join(repoRoot, "test/fixtures/fake-codex.mjs");
  await writeFile(fakeCli, [
    "#!/bin/sh",
    `WINDLINE_CODEX_SCENARIO=${shellQuote(scenarioPath)} WINDLINE_CODEX_LOG=${shellQuote(logPath)} exec node ${shellQuote(fakeScript)} "$@"`,
    "",
  ].join("\n"));
  await chmod(fakeCli, 0o755);

  const config = [
    "[windline-codex]",
    `codexPath = ${tomlString(fakeCli)}`,
    ...(options.codexConfig?.allowNativeTools === undefined ? [] : [`allowNativeTools = ${options.codexConfig.allowNativeTools}`]),
    ...(options.codexConfig?.nativeSandbox === undefined ? [] : [`nativeSandbox = ${tomlString(options.codexConfig.nativeSandbox)}`]),
    ...(options.codexConfig?.disabledTools === undefined ? [] : [`disabledTools = ${JSON.stringify(options.codexConfig.disabledTools)}`]),
    ...(options.agentConfig?.allowUnmediatedNativeTools === undefined ? [] : ["", "[windline-agent]", `allowUnmediatedNativeTools = ${options.agentConfig.allowUnmediatedNativeTools}`]),
    "",
  ].join("\n");
  await writeFile(join(home, "config.toml"), config);

  const probeDir = join(pluginHome, "test-probe");
  await mkdir(probeDir, { recursive: true });
  const probeStateUrl = pathToFileURL(join(repoRoot, "test/fixtures/probe-state.ts")).href;
  await writeFile(join(probeDir, "windline.json"), JSON.stringify({
    name: "test-probe",
    entry: "probe.ts",
    want: ["inference@1", "agent@1"],
    hooks: ["agent@1:AgentInteraction"],
  }));
  await writeFile(join(probeDir, "probe.ts"), `import { bindProbeContext, respondToProbeInteraction } from ${JSON.stringify(probeStateUrl)};\nexport default { hooks: { "agent@1:AgentInteraction": { end(end: any) { void respondToProbeInteraction(end.envelope.data); } } }, init(context: unknown) { bindProbeContext(context); } };\n`);

  const { startCore } = await import(coreEntry) as { startCore(options: { home: string; scopeCallTimeoutMs?: number }): Promise<CoreRuntime> };
  const core = await startCore({ home, scopeCallTimeoutMs: 5000 });
  const readLog = async () => {
    const contents = await readFile(logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { direction: string; message: Record<string, any> });
  };

  return {
    home,
    core,
    codexHome,
    readLog,
    requests: async (method) => (await readLog()).filter((entry) =>
      entry.direction === "client" && (method === undefined || entry.message.method === method),
    ).map((entry) => entry.message),
    callAgent: (method, ...args) => callScope("agent@1", "windline-agent", method, ...args),
    createDelegation(userId, permissions) {
      const token = core.tokens.mint({ userId }).token;
      return core.tokens.signDelegation({ token, plugin: "windline-agent", permissions }).delegation;
    },
    async setApprovalResponder(delegation, approved) {
      // Loaded by the test probe in the same Core process.
      const probe = await import(pathToFileURL(join(repoRoot, "test/fixtures/probe-state.ts")).href);
      probe.setApprovalResponder(delegation, approved);
    },
    async dispose() {
      await core.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function grantUser(core: CoreRuntime, userId: string, permissions: string[]): void {
  for (const permission of permissions) core.permissions.grantUserPermission(userId, permission);
}

export async function waitFor<T>(read: () => Promise<T | null | undefined>, predicate: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value != null && predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for an agent run to settle.`);
}
