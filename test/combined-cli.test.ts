import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";

type ProcessResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type RpcLog = { direction: string; message: Record<string, any> };

const repoRoot = resolve(import.meta.dir, "..");
const coreRepo = resolve(repoRoot, "../core");
const agentRepo = resolve(repoRoot, "../agent");
const coreCli = join(coreRepo, "bin/windline.ts");
const fakeAppServer = join(import.meta.dir, "fixtures/fake-codex.mjs");
const temporaryRoots: string[] = [];

const agentServiceGrants = [
  "agent.projects.read",
  "agent.projects.write",
  "agent.sessions.create",
  "agent.sessions.*",
  "inference.models.read",
  "inference.run",
  "inference.providers.windline-codex.run",
  "inference.native_tools.use",
];

const cliOwnerGrants = [
  "agent.projects.read",
  "agent.projects.write",
  "agent.sessions.create",
  "agent.sessions.*",
  "inference.models.read",
  "inference.run",
  "inference.providers.windline-codex.run",
  "inference.native_tools.use",
];

afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function installPlugin(home: string, name: string, sourceRepo: string): Promise<void> {
  const destination = join(home, "plugins", name);
  await mkdir(destination, { recursive: true });
  await cp(join(sourceRepo, "windline.json"), join(destination, "windline.json"));
  await cp(join(sourceRepo, "src"), join(destination, "src"), { recursive: true });
  const sourceModules = join(sourceRepo, "node_modules");
  const fallbackModules = resolve(sourceRepo, "../core/node_modules");
  const modules = await access(sourceModules).then(() => sourceModules, () => fallbackModules);
  await symlink(modules, join(destination, "node_modules"), "dir");
}

async function createCombinedHome(): Promise<{ root: string; home: string; workspace: string; scenarioPath: string; logPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-combined-cli-"));
  temporaryRoots.push(root);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "codex-app-server.jsonl");
  const fakeCli = join(root, "fake-codex");
  await mkdir(workspace, { recursive: true });
  await installPlugin(home, "windline-codex", repoRoot);
  await installPlugin(home, "windline-agent", agentRepo);
  await writeFile(scenarioPath, JSON.stringify({ turns: [{ textDeltas: ["first fixture reply"] }] }));
  await writeFile(logPath, "");
  await writeFile(fakeCli, [
    "#!/bin/sh",
    `WINDLINE_CODEX_SCENARIO=${shellQuote(scenarioPath)} WINDLINE_CODEX_LOG=${shellQuote(logPath)} exec node ${shellQuote(fakeAppServer)} "$@"`,
    "",
  ].join("\n"));
  await chmod(fakeCli, 0o700);
  await writeFile(join(home, "config.toml"), [
    "[windline-agent]",
    "allowUnmediatedNativeTools = true",
    "",
    "[windline-codex]",
    `codexPath = ${JSON.stringify(fakeCli)}`,
    "allowNativeTools = true",
    'nativeSandbox = "read-only"',
    "",
  ].join("\n"));

  const core = await startCore({ home, log: () => {} });
  try {
    const service = core.permissions.createUser("windline-agent-service");
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
    for (const permission of agentServiceGrants) {
      core.permissions.grantUserPermission(service.id, permission);
      expect(core.permissions.check({ permission, principal: "plugin:windline-agent" }).allowed).toBe(true);
    }
    for (const permission of cliOwnerGrants) {
      core.permissions.grantUserPermission("root", permission);
      expect(core.permissions.check({ permission, userId: "root" }).allowed).toBe(true);
    }
  } finally {
    await core.stop();
  }
  return { root, home, workspace, scenarioPath, logPath };
}

async function runCoreCli(
  home: string,
  cwd: string,
  args: string[],
  input?: string,
): Promise<ProcessResult> {
  const child = spawn(process.execPath, [coreCli, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      WINDLINE_HOME: home,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
  const result = new Promise<ProcessResult>((resolveResult, rejectResult) => {
    child.once("error", rejectResult);
    child.once("close", (code, signal) => resolveResult({ code, signal, stdout, stderr }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  child.once("close", () => clearTimeout(timer));
  child.stdin.end(input ?? "");
  return result;
}

async function readRpcLog(path: string): Promise<RpcLog[]> {
  const contents = await readFile(path, "utf8");
  return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line) as RpcLog);
}

test("combined Codex and Agent CLIs create a project and resume a session across Core processes", async () => {
  const env = await createCombinedHome();

  const models = await runCoreCli(env.home, env.workspace, ["plugin", "codex", "models"]);
  expect(models).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(models.stdout).toContain("gpt-5.2");
  expect(models.stdout).toContain("gpt-5.1");

  const projectResult = await runCoreCli(env.home, env.workspace, [
    "plugin", "agent", "project", "create",
    "--name", "Combined CLI fixture",
    "--workspace", env.workspace,
    "--provider", "windline-codex",
    "--model", "gpt-5.2",
    "--json",
  ]);
  expect(projectResult).toMatchObject({ code: 0, signal: null, stderr: "" });
  const project = JSON.parse(projectResult.stdout) as { id: string; name: string; defaultModel: { provider: string; model: string } };
  expect(project).toMatchObject({
    name: "Combined CLI fixture",
    defaultModel: { provider: "windline-codex", model: "gpt-5.2" },
  });

  const sessionResult = await runCoreCli(env.home, env.workspace, [
    "plugin", "agent", "session", "create",
    "--project", project.id,
    "--title", "Combined CLI conversation",
    "--provider", "windline-codex",
    "--model", "gpt-5.2",
    "--json",
  ]);
  expect(sessionResult).toMatchObject({ code: 0, signal: null, stderr: "" });
  const session = JSON.parse(sessionResult.stdout) as { id: string; projectId: string; title: string; ownerUserId: string };
  expect(session).toMatchObject({
    projectId: project.id,
    title: "Combined CLI conversation",
    ownerUserId: "root",
  });

  const sent = await runCoreCli(env.home, env.workspace, [
    "plugin", "agent", "session", "send", session.id, "Start the fixture conversation.", "--json",
  ]);
  expect(sent.code).toBe(0);
  expect(sent.signal).toBeNull();
  expect(sent.stderr.trim()).toBe('plugin windline-agent: Inference provider "windline-codex" compacts without exposing boundaries; transcript continuity may be degraded.');
  expect(JSON.parse(sent.stdout)).toMatchObject({
    sessionId: session.id,
    outcome: "completed",
    text: "first fixture reply",
  });

  await writeFile(env.scenarioPath, JSON.stringify({ turns: [{ textDeltas: ["second fixture reply"] }] }));
  const resumed = await runCoreCli(env.home, env.workspace, [
    "plugin", "agent", "session", "resume", session.id, "--json",
  ], "Continue the fixture conversation.\n");
  expect(resumed.code).toBe(0);
  expect(resumed.signal).toBeNull();
  expect(resumed.stderr.trim()).toBe('plugin windline-agent: Inference provider "windline-codex" compacts without exposing boundaries; transcript continuity may be degraded.');
  expect(resumed.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      sessionId: session.id,
      outcome: "completed",
      text: "second fixture reply",
    }),
  ]);

  const rows = await readRpcLog(env.logPath);
  const requests = rows.filter((row) => row.direction === "client").map((row) => row.message);
  const threadStarts = requests.filter((message) => message.method === "thread/start");
  const threadResumes = requests.filter((message) => message.method === "thread/resume");
  const turnStarts = requests.filter((message) => message.method === "turn/start");
  expect(threadStarts).toHaveLength(1);
  expect(threadResumes).toHaveLength(1);
  expect(turnStarts).toHaveLength(2);

  const threadStartResponse = rows.find((row) => row.direction === "server" && row.message.id === threadStarts[0].id);
  const threadId = threadStartResponse?.message.result?.thread?.id;
  expect(typeof threadId).toBe("string");
  expect(threadStarts[0].params.sandbox).toBe("read-only");
  expect(threadResumes[0].params).toMatchObject({ threadId, sandbox: "read-only" });
  expect(turnStarts.map((message) => message.params.threadId)).toEqual([threadId, threadId]);
  expect(turnStarts.every((message) => message.params.sandboxPolicy?.type === "readOnly" && message.params.sandboxPolicy.networkAccess === false)).toBe(true);
});
