import { expect, it } from "bun:test";
import { appendFile, cp, mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliPrompts } from "@windline/sdk";
import { runCli } from "../../core/src/cli.js";
import { PromptCancelled } from "../../core/src/cli-prompts.js";

const name = "windline-codex";
const configWithEnv = 'apiKeyEnv = "FIXTURE_ORIGINAL_ENV"';
const secretRef = "secret:fixture-api-key:fixture-vault";

async function fixture(home: string, auth = "", signedIn = false, version = "0.178.0") {
  const dir = join(home, "plugins", name);
  await mkdir(dir, { recursive: true });
  await cp(join(import.meta.dir, "../windline.json"), join(dir, "windline.json"));
  await cp(join(import.meta.dir, "../src"), join(dir, "src"), { recursive: true });
  await symlink(join(import.meta.dir, "../node_modules"), join(dir, "node_modules"), "dir");

  const initial = join(home, "initial-cli");
  const replacement = join(home, "replacement-cli");
  const log = join(home, "binary.log");
  const config = join(home, "config.toml");
  const scenario = join(home, "scenario.json");
  await writeFile(scenario, JSON.stringify({ requireLogin: !signedIn }));
  const server = join(import.meta.dir, "fixtures/fake-codex.mjs");
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo version >> "${log}"
  echo "codex-cli ${version}"
  exit 0
elif [ "$*" = "debug models --bundled" ]; then
  echo catalog >> "${log}"
  echo '{"models":[{"slug":"fixture"}]}'
  exit 0
fi
export WINDLINE_CODEX_SCENARIO="${scenario}" WINDLINE_CODEX_LOG="${log}"
exec node "${server}" "$@"
`;
  await writeFile(log, "");
  await writeFile(initial, script, { mode: 0o700 });
  await writeFile(replacement, script, { mode: 0o700 });
  await writeFile(config, `[${name}]
codexPath = ${JSON.stringify(initial)}
handoffTokenCap = 2048
${auth}
`);
  return { initial, replacement, config, log };
}

function invoke(home: string, args: string[], choices: string[], prompts: Partial<CliPrompts> = {}, interactive = true) {
  const output: string[] = [];
  const cliPrompts: CliPrompts = {
    async select(message, options) {
      const choice = choices.shift();
      const selected = options.find(option => option.value === choice);
      if (!selected) throw new Error(`Unexpected selection for ${message}`);
      return selected.value;
    },
    async confirm(_message, initialValue) {
      expect(initialValue).toBe(false);
      return false;
    },
    async text() { throw new Error("Unexpected text prompt."); },
    async password() { throw new Error("Unexpected password prompt."); },
    async multiselect() { throw new Error("Unexpected multiselect prompt."); },
    ...prompts,
  };
  const io = { out: (line: string) => { output.push(line); }, err: (line: string) => { output.push(line); } };
  return runCli(["plugin", "codex", ...args], io, { home, interactive, pluginPrompts: cliPrompts })
    .then(code => ({ code, output: output.join("\n") }));
}

it("advertises setup and prints guidance without probing binaries or prompting", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
  const files = await fixture(temp.path, configWithEnv);

  const help = await invoke(temp.path, ["setup", "--help"], []);
  expect(help.code).toBe(0);
  expect(help.output).toContain("--json");
  const json = await invoke(temp.path, ["setup", "--json"], []);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.output).guidance.join("\n")).toContain("secret:<id>:<provider>");
  const piped = await invoke(temp.path, ["setup"], [], {}, false);
  expect(piped).toMatchObject({ code: 0 });
  expect(piped.output).toContain("in a terminal");
  expect(await readFile(files.log, "utf8")).toBe("");
  expect(json.output + piped.output).not.toContain("FIXTURE_ORIGINAL_ENV");
});

it("checks the exact verified CLI builds during Windline-only setup", async () => {
  for (const version of ["0.178.0", "0.180.0", "0.179.0"]) {
    await using temp = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
    const files = await fixture(temp.path, "userDisableCodexTools = true", false, version);
    const result = await invoke(temp.path, ["setup"], ["keep", "keep"]);
    if (version === "0.179.0") {
      expect(await readFile(files.log, "utf8")).not.toContain("catalog");
      expect(result.code).toBe(1);
      expect(result.output).toContain("codex-cli 0.178.0 or codex-cli 0.180.0");
    } else {
      expect(await readFile(files.log, "utf8")).toContain("catalog");
      expect(result.code).toBe(0);
      expect(result.output).toContain(`Checked Codex CLI ${version}.`);
    }
  }
});

it("declines a combined change by default, then saves the binary and credential source together", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
  const files = await fixture(temp.path, configWithEnv);
  const original = await readFile(files.config, "utf8");
  const options: Partial<CliPrompts> = {
    async text(_message, opts) {
      expect(opts?.validate?.("relative/path")).toBeDefined();
      expect(opts?.validate?.(files.replacement)).toBeUndefined();
      return files.replacement;
    },
    async password(_message, opts) {
      expect(opts?.validate?.("fixture-plaintext")).toBeDefined();
      expect(opts?.validate?.(secretRef)).toBeUndefined();
      return secretRef;
    },
  };
  const declined = await invoke(temp.path, ["setup"], ["custom", "secret"], options);
  expect(declined.code).toBe(0);
  expect(await readFile(files.config, "utf8")).toBe(original);
  expect(await readFile(files.log, "utf8")).toBe("");

  const saved = await invoke(temp.path, ["setup"], ["custom", "secret"], { ...options,
    async confirm(_message, initialValue) {
      expect(initialValue).toBe(false);
      return true;
    },
  });
  expect(saved.code).toBe(0);
  expect(saved.output).toContain("Setup settings saved.");
  expect(saved.output).not.toContain(secretRef);
  expect(saved.output).not.toContain("FIXTURE_ORIGINAL_ENV");
  expect(await readFile(files.config, "utf8")).toContain(`codexPath = ${JSON.stringify(files.replacement)}`);
  expect(await readFile(files.config, "utf8")).toContain(`apiKeySecret = ${JSON.stringify(secretRef)}`);
  expect(await readFile(files.config, "utf8")).toContain("handoffTokenCap = 2048");
  expect(await readFile(files.config, "utf8")).not.toContain("apiKeyEnv");
  const log = await readFile(files.log, "utf8");
  expect(log).toContain("version");
  expect(log).not.toContain("login");
});

it("preserves a concurrent config edit and stops a cancelled prompt", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
  const files = await fixture(temp.path);
  const cancelled = await invoke(temp.path, ["setup"], [], {
    async select() { throw new PromptCancelled("Cancelled."); },
  });
  expect(cancelled.code).toBe(130);
  expect(await readFile(files.log, "utf8")).toBe("");

  const stale = await invoke(temp.path, ["setup"], ["keep", "env"], {
    async text(_message, opts) { return opts!.defaultValue!; },
    async confirm() {
      await appendFile(files.config, "pauseNewRuns = false\n");
      return true;
    },
  });
  expect(stale.code).toBe(1);
  expect(stale.output).toContain("rerun setup");
  const config = await readFile(files.config, "utf8");
  expect(config).toContain("pauseNewRuns = false");
  expect(config).not.toContain("apiKeyEnv");

  const saved = await invoke(temp.path, ["setup"], ["keep", "env"], {
    async text(_message, opts) { return opts!.defaultValue!; },
    async confirm() { return true; },
  });
  expect(saved.code).toBe(0);
  expect(await readFile(files.config, "utf8")).toContain('apiKeyEnv = "OPENAI_API_KEY"');
});

it("keeps an existing isolated login and waits for explicit consent on first-time sign-in", async () => {
  await using existing = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
  const signedIn = await fixture(existing.path, "", true);
  const kept = await invoke(existing.path, ["setup"], ["keep", "subscription"]);
  expect(kept.code).toBe(0);
  expect(kept.output).toContain("already signed in");
  expect(await readFile(signedIn.log, "utf8")).not.toContain("chatgptDeviceCode");

  await using fresh = await mkdtempDisposable(join(tmpdir(), "windline-codex-setup-"));
  const signedOut = await fixture(fresh.path);
  const declined = await invoke(fresh.path, ["setup"], ["keep", "subscription", "device"]);
  expect(declined.code).toBe(0);
  expect(await readFile(signedOut.log, "utf8")).not.toContain("chatgptDeviceCode");
  const ready = await invoke(fresh.path, ["setup"], ["keep", "subscription", "device"], {
    async confirm(_message, initialValue) {
      expect(initialValue).toBe(false);
      return true;
    },
  });
  expect(ready.code).toBe(0);
  expect(ready.output).toContain("Login completed.");
  expect(await readFile(signedOut.log, "utf8")).toContain("chatgptDeviceCode");
});
