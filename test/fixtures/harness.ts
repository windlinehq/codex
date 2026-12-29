import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { configPermissions } from "@windline/sdk";
import { callScope, readEventEnds, resetEventEnds } from "./probe-state.js";

const repoRoot = resolve(import.meta.dir, "../..");
const codexRepo = join(repoRoot);
const coreEntry = pathToFileURL(join(repoRoot, "../core/src/index.ts")).href;
const agentRepo = resolve(repoRoot, "../agent");

type Scenario = Record<string, unknown>;

type CoreRuntime = {
  providers(ref: string): string[];
  plugins: Array<{ manifest: { name: string }; dataDir: string }>;
  getRootCliToken(): string;
  tokens: { signDelegation(input: { token: string; plugin: string; permissions: string[] }): { delegation: string } };
  permissions: {
    createUser(id: string, options?: { actor?: { token: string } }): { id: string };
    attachPrincipal(principal: string, userId: string, actor?: { token: string }): void;
    grantUserPermission(userId: string, node: string, actor?: { token: string }): void;
  };
  stop(): Promise<void>;
};

export type TestHarness = {
  home: string;
  core: CoreRuntime;
  fakeCli: string;
  scenarioPath: string;
  logPath: string;
  codexHome: string;
  readLog(): Promise<Array<{ direction: string; message: Record<string, unknown> }>>;
  requests(method?: string): Promise<Array<Record<string, unknown>>>;
  eventEnds(): Array<Record<string, unknown>>;
  call(method: string, ...args: unknown[]): Promise<any>;
  callAgent(method: string, ...args: unknown[]): Promise<any>;
  enableTestPermissions(): void;
  enableNativeToolsPermission(): void;
  dispose(): Promise<void>;
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export async function installPlugin(home: string, name: string, sourceRepo: string, includeNodeModules: boolean): Promise<void> {
  const destination = join(home, "plugins", name);
  await mkdir(destination, { recursive: true });
  await cp(join(sourceRepo, "windline.json"), join(destination, "windline.json"));
  await cp(join(sourceRepo, "src"), join(destination, "src"), { recursive: true });
  if (includeNodeModules) {
    const configuredModules = join(sourceRepo, "node_modules");
    const fallbackModules = resolve(sourceRepo, "../core/node_modules");
    const dependencyModules = await access(configuredModules).then(() => configuredModules, () => fallbackModules);
    await symlink(dependencyModules, join(destination, "node_modules"), "dir");
  }
}

export async function createHarness(options: {
  log?: (line: string) => void;
  scenario?: Scenario;
  withAgent?: boolean;
  codexPath?: string;
  pluginConfig?: Record<string, string | boolean | number | string[]>;
} = {}): Promise<TestHarness> {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-test-"));
  const home = join(root, "home");
  const pluginHome = join(home, "plugins");
  const codexHome = join(home, "data", "windline-codex", "sessions", "codex-home");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "app-server.jsonl");
  const fakeCli = join(root, "fake-codex");
  await mkdir(pluginHome, { recursive: true });
  await installPlugin(home, "windline-codex", codexRepo, true);
  if (options.withAgent) await installPlugin(home, "windline-agent", agentRepo, true);

  await writeFile(scenarioPath, JSON.stringify(options.scenario ?? {}));
  await writeFile(logPath, "");
  const fakeScript = join(repoRoot, "test/fixtures/fake-codex.mjs");
  await writeFile(fakeCli, [
    "#!/bin/sh",
    `WINDLINE_CODEX_SCENARIO=${shellQuote(scenarioPath)} WINDLINE_CODEX_LOG=${shellQuote(logPath)} exec node ${shellQuote(fakeScript)} "$@"`,
    "",
  ].join("\n"));
  await chmod(fakeCli, 0o755);

  const pluginConfig = { codexPath: options.codexPath ?? fakeCli, ...options.pluginConfig };
  const config = `[windline-codex]\n${Object.entries(pluginConfig).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n")}\n`;
  await writeFile(join(home, "config.toml"), config);

  const probeDir = join(pluginHome, "test-probe");
  await mkdir(probeDir, { recursive: true });
  const probeStateUrl = pathToFileURL(join(repoRoot, "test/fixtures/probe-state.ts")).href;
  await writeFile(join(probeDir, "windline.json"), JSON.stringify({
    name: "test-probe",
    entry: "probe.ts",
    want: ["inference@1", ...(options.withAgent ? ["agent@1"] : [])],
    hooks: ["inference@1:RunStart", "inference@1:Compaction"],
  }));
  await writeFile(join(probeDir, "probe.ts"), `import { bindProbeContext, recordEventEnd } from ${JSON.stringify(probeStateUrl)};\nexport default { hooks: { "inference@1:RunStart": { end(end: unknown) { recordEventEnd(end); } }, "inference@1:Compaction": { end(end: unknown) { recordEventEnd(end); } } }, init(context: unknown) { bindProbeContext(context); } };\n`);
  resetEventEnds();

  const { startCore } = await import(coreEntry) as { startCore(options: { home: string; log?: (line: string) => void; scopeCallTimeoutMs?: number }): Promise<CoreRuntime> };
  const core = await startCore({ home, log: options.log, scopeCallTimeoutMs: 5000 });
  const permissionUsers = new Map<string, string>();
  function grantPermission(principal: string, permission: string) {
    const token = core.getRootCliToken();
    const actor = { token };
    let userId = permissionUsers.get(principal);
    if (!userId) {
      const user = core.permissions.createUser(`test-user-${principal.replaceAll(/[^a-z0-9-]/gi, "-")}`, { actor });
      userId = user.id;
      permissionUsers.set(principal, userId);
      core.permissions.attachPrincipal(`plugin:${principal}`, userId, actor);
    }
    core.permissions.grantUserPermission(userId, permission, actor);
  }
  const readLog = async () => {
    const text = await readFile(logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { direction: string; message: Record<string, unknown> });
  };

  return {
    home,
    core,
    fakeCli,
    scenarioPath,
    logPath,
    codexHome,
    readLog,
    requests: async (method) => (await readLog()).filter((entry) =>
      entry.direction === "client" && (method === undefined || entry.message.method === method),
    ).map((entry) => entry.message),
    eventEnds: () => readEventEnds(),
    call: (method, ...args) => callScope("inference@1", "windline-codex", method, ...args),
    callAgent: (method, ...args) => callScope("agent@1", "windline-agent", method, ...args),
    enableTestPermissions() {
      for (const permission of [
        "inference.models.read",
        "inference.run",
        "inference.providers.windline-codex.run",
        "agent.sessions.create",
        configPermissions.read("windline-codex"),
        configPermissions.write("windline-codex"),
      ]) grantPermission("test-probe", permission);
      // windline-agent calls inference providers under its own plugin principal.
      grantPermission("windline-agent", "inference.models.read");
    },
    enableNativeToolsPermission() {
      grantPermission("test-probe", "inference.native_tools.use");
    },
    async dispose() {
      await core.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function entry(id: string, seq: number, role: string, parts: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id,
    seq,
    role,
    kind: "message",
    status: "completed",
    parts,
    hash: `fixture-hash-${id}`,
    createdAt: seq,
    ...extra,
  };
}

export function handoff(sessionId: string, entries: unknown[], inputEntryId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    sessionId,
    runId: `run-${inputEntryId}`,
    target: { provider: "windline-codex", model: "gpt-5.2" },
    entries,
    input: { fromEntryId: inputEntryId },
    tools: [],
    ...extra,
  };
}

export async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for app-server traffic.`);
}
