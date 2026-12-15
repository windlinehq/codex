import { afterEach, describe, expect, it } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type CliResult = { code: number; stdout: string; stderr: string };
type CliHome = {
  root: string;
  home: string;
  scenarioPath: string;
  logPath: string;
  codexHome: string;
  env: Record<string, string>;
  run(args: string[], extraEnv?: Record<string, string>): Promise<CliResult>;
  start(args: string[], extraEnv?: Record<string, string>): ReturnType<typeof Bun.spawn>;
  rpc(): Promise<Array<{ direction: string; message: Record<string, any> }>>;
};

const active: CliHome[] = [];
const codexRoot = resolve(import.meta.dir, "..");
const coreBin = resolve(codexRoot, "../core/bin/windline.ts");
const fakeAppServer = join(import.meta.dir, "fixtures/fake-codex.mjs");

afterEach(async () => {
  for (const home of active.splice(0)) await rm(home.root, { recursive: true, force: true });
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function readStream(stream: number | ReadableStream<Uint8Array> | undefined): Promise<string> {
  if (stream === undefined || typeof stream === "number") return "";
  return new Response(stream).text();
}

async function createCliHome(options: {
  scenario?: Record<string, unknown>;
  config?: Record<string, string | boolean | number>;
} = {}): Promise<CliHome> {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-cli-"));
  const home = join(root, "home");
  const pluginDir = join(home, "plugins", "windline-codex");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "app-server.jsonl");
  const fakeCli = join(root, "fake-codex");
  await mkdir(pluginDir, { recursive: true });
  await cp(join(codexRoot, "windline.json"), join(pluginDir, "windline.json"));
  await cp(join(codexRoot, "src"), join(pluginDir, "src"), { recursive: true });
  await symlink(join(codexRoot, "node_modules"), join(pluginDir, "node_modules"), "dir");
  await writeFile(scenarioPath, JSON.stringify(options.scenario ?? {}));
  await writeFile(logPath, "");
  await writeFile(fakeCli, [
    "#!/bin/sh",
    `WINDLINE_CODEX_SCENARIO=${shellQuote(scenarioPath)} WINDLINE_CODEX_LOG=${shellQuote(logPath)} exec node ${shellQuote(fakeAppServer)} "$@"`,
    "",
  ].join("\n"));
  await chmod(fakeCli, 0o700);
  const config = { codexPath: fakeCli, ...options.config };
  await writeFile(join(home, "config.toml"), `[windline-codex]\n${Object.entries(config).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n")}\n`);

  const env = { ...process.env, WINDLINE_HOME: home } as Record<string, string>;
  const testHome: CliHome = {
    root,
    home,
    scenarioPath,
    logPath,
    codexHome: join(home, "data", "windline-codex", "sessions", "codex-home"),
    env,
    start(args, extraEnv = {}) {
      return Bun.spawn([process.execPath, coreBin, "plugin", "codex", ...args], {
        cwd: root,
        env: { ...env, ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
    },
    async run(args, extraEnv = {}) {
      const child = this.start(args, extraEnv);
      const [stdout, stderr, code] = await Promise.all([
        readStream(child.stdout),
        readStream(child.stderr),
        child.exited,
      ]);
      return { code, stdout, stderr };
    },
    async rpc() {
      const contents = await readFile(logPath, "utf8").catch(() => "");
      return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
  };
  active.push(testHome);
  return testHome;
}

async function waitForRpc(home: CliHome, method: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await home.rpc();
    if (rows.some((row) => row.direction === "client" && row.message.method === method)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${method}.`);
}

describe("Codex plugin CLI through Core", () => {
  it("prints help and uses exit code 2 for invalid command arguments", async () => {
    const home = await createCliHome();
    const help = await home.run([]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("windline plugin codex login [--device-code]");
    const invalid = await home.run(["login", "--unknown"]);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("Usage");
  });

  it("completes ChatGPT browser login in the isolated Codex home", async () => {
    const home = await createCliHome({ scenario: { requireLogin: true, login: { success: true } } });
    const result = await home.run(["login"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("https://auth.openai.com/codex/login");
    expect(result.stdout).toContain("ChatGPT login completed.");
    const rows = await home.rpc();
    expect(rows.find((row) => row.direction === "client" && row.message.method === "account/login/start")?.message.params)
      .toEqual({ type: "chatgpt" });
    expect(rows.some((row) => row.direction === "server" && row.message.method === "account/login/completed" && row.message.params.success)).toBe(true);
    expect(rows.find((row) => row.direction === "meta")?.message.codexHome).toBe(home.codexHome);
  });

  it("supports device-code login and hides server error details on failure", async () => {
    const deviceHome = await createCliHome({ scenario: { login: { success: true } } });
    const device = await deviceHome.run(["login", "--device-code"]);
    expect(device.code).toBe(0);
    expect(device.stdout).toContain("https://auth.openai.com/codex/device");
    expect(device.stdout).toContain("ABCD-EFGH");
    expect((await deviceHome.rpc()).find((row) => row.direction === "client" && row.message.method === "account/login/start")?.message.params)
      .toEqual({ type: "chatgptDeviceCode" });

    const failedHome = await createCliHome({ scenario: { login: { success: false, error: "fixture private failure detail" } } });
    const failed = await failedHome.run(["login"]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("Codex login failed.");
    expect(failed.stderr).not.toContain("fixture private failure detail");
  });

  it("rejects both OAuth login forms before app-server startup when any API key setting exists", async () => {
    const sentinel = "private-configured-api-key";
    const keySettings: Array<Record<string, string | boolean | number>> = [
      { apiKey: sentinel },
      { apiKeyEnv: "WINDLINE_TEST_CODEX_API_KEY" },
      { apiKeySecret: "private-test-secret-id" },
    ];
    for (const setting of keySettings) {
      for (const args of [["login"], ["login", "--device-code"]]) {
        const home = await createCliHome({ config: setting });
        const result = await home.run(args, { WINDLINE_TEST_CODEX_API_KEY: sentinel });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("Remove apiKey, apiKeyEnv, or apiKeySecret");
        expect(result.stderr + result.stdout).not.toContain(sentinel);
        expect(result.stderr + result.stdout).not.toContain("private-test-secret-id");
        expect(await home.rpc()).toEqual([]);
      }
    }
  });

  it("cancels an in-progress login when interrupted", async () => {
    const home = await createCliHome({ scenario: { login: { completion: "pending" } } });
    const child = home.start(["login"]);
    const stdoutPromise = readStream(child.stdout);
    const stderrPromise = readStream(child.stderr);
    await waitForRpc(home, "account/login/start");
    child.kill("SIGINT");
    const [stdout, stderr, code] = await Promise.all([stdoutPromise, stderrPromise, child.exited]);
    expect(code).toBe(1);
    expect(stdout).toContain("https://auth.openai.com/codex/login");
    expect(stderr).toContain("Codex login was cancelled.");
    expect((await home.rpc()).some((row) => row.direction === "client" && row.message.method === "account/login/cancel"))
      .toBe(true);
  });

  it("reports signed-out status without requiring auth and logs out through app-server", async () => {
    const home = await createCliHome({ scenario: { requireLogin: true } });
    const status = await home.run(["status", "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual({
      signedIn: false,
      requiresOpenaiAuth: true,
      authSource: "codex-home",
    });
    expect((await home.rpc()).some((row) => row.direction === "client" && row.message.method === "model/list")).toBe(false);

    const logout = await home.run(["logout", "--json"]);
    expect(logout.code).toBe(0);
    expect(JSON.parse(logout.stdout)).toEqual({ loggedOut: true, configuredApiKey: false });
    expect((await home.rpc()).some((row) => row.direction === "client" && row.message.method === "account/logout")).toBe(true);
  });

  it("lists paginated models and keeps configured API keys ephemeral and out of logs", async () => {
    const secret = "cli-fixture-api-key-do-not-print";
    const home = await createCliHome({ config: { apiKeyEnv: "WINDLINE_TEST_CODEX_API_KEY" } });
    const result = await home.run(["models", "--json"], { WINDLINE_TEST_CODEX_API_KEY: secret });
    expect(result.code).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(JSON.parse(result.stdout).map((model: { id: string }) => model.id)).toEqual(["gpt-5.2", "gpt-5.1"]);
    const rows = await home.rpc();
    expect(rows.filter((row) => row.direction === "client" && row.message.method === "model/list")).toHaveLength(2);
    expect(rows.find((row) => row.direction === "client" && row.message.method === "account/login/start")?.message.params)
      .toEqual({ type: "apiKey", apiKeyPresent: true });
    expect(JSON.stringify(rows)).not.toContain(secret);
    const codexConfig = await readFile(join(home.codexHome, "config.toml"), "utf8");
    expect(codexConfig).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(codexConfig).not.toContain(secret);

    const status = await home.run(["status"] , { WINDLINE_TEST_CODEX_API_KEY: secret });
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("managed by windline-codex configuration");
    const logout = await home.run(["logout"], { WINDLINE_TEST_CODEX_API_KEY: secret });
    expect(logout.code).toBe(0);
    expect(logout.stdout).toContain("API key remains configured");
  });
});
