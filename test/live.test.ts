import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it } from "bun:test";

const cliPath = process.env.WINDLINE_CODEX_CLI ?? process.env.PATH?.split(delimiter)
  .map((directory) => join(directory, process.platform === "win32" ? "codex.exe" : "codex"))
  .find((candidate) => existsSync(candidate)) ?? "";

type RecordedRequest = { path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> };

function runCodex(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const output = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code === 0) resolve(output);
      else reject(new Error(`Codex exited with ${signal ?? code}: ${output.stderr || output.stdout}`));
    });
  });
}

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

it.skipIf(!cliPath)("runs the installed Codex CLI against a local mock Responses API with an isolated home", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-live-"));
  const codexHome = join(root, "codex-home");
  const workspace = join(root, "workspace");
  const requests: RecordedRequest[] = [];
  await mkdir(codexHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch {}
      requests.push({ path: request.url ?? "", headers: request.headers, body });
      if (request.method !== "POST" || !request.url?.endsWith("/responses")) {
        response.writeHead(404);
        response.end("not found");
        return;
      }

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const responseId = "resp_windline_offline";
      const events = [
        { type: "response.created", response: { id: responseId } },
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            role: "assistant",
            id: "msg_windline_offline",
            content: [{ type: "output_text", text: "OFFLINE_OK" }],
          },
        },
        {
          type: "response.completed",
          response: {
            id: responseId,
            usage: {
              input_tokens: 12,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 1,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 13,
            },
          },
        },
      ];
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });

  let apiUrl = "";
  try {
    apiUrl = await listen(server);
    await writeFile(join(codexHome, "config.toml"), [
      'model = "gpt-5.2"',
      'model_provider = "windline-local"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      'check_for_update_on_startup = false',
      'cli_auth_credentials_store = "ephemeral"',
      "",
      "[features]",
      "responses_websockets = false",
      "",
      "[model_providers.windline-local]",
      'name = "Windline offline fixture"',
      `base_url = "${apiUrl}/v1"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "",
      `[projects.${JSON.stringify(workspace)}]`,
      'trust_level = "trusted"',
      "",
    ].join("\n"));

    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      HOME: join(root, "user-home"),
      OPENAI_API_KEY: "windline-offline-fixture-key",
      CODEX_DISABLE_TELEMETRY: "1",
    };
    await mkdir(env.HOME, { recursive: true });
    const result = await runCodex([
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--model",
      "gpt-5.2",
      "--cd",
      workspace,
      "Reply with exactly the text OFFLINE_OK.",
    ], { cwd: workspace, env, timeoutMs: 30_000 });

    expect(result.stdout).toContain("OFFLINE_OK");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/v1/responses");
    expect(requests[0]?.body.model).toBe("gpt-5.2");
    expect(JSON.stringify(requests[0]?.body)).toContain("OFFLINE_OK");
    expect(requests[0]?.headers.authorization).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
