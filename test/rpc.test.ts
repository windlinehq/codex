import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CodexAppServer } from "../src/rpc.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("Codex app-server JSON-RPC transport", () => {
  it("handshakes, omits the jsonrpc version field, and answers server requests", async () => {
    const directory = await mkdtemp(join(tmpdir(), "windline-codex-rpc-"));
    temporaryDirectories.push(directory);
    const executable = join(directory, "fake-codex");
    await writeFile(executable, `#!/usr/bin/env node
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
let waiting;
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: message.id, result: { ready: true } }) + "\\n");
    return;
  }
  if (message.method === "initialized") return;
  if (message.method === "roundtrip") {
    waiting = message;
    process.stdout.write(JSON.stringify({ id: "server-call", method: "fixture/approve", params: { action: "read" } }) + "\\n");
    return;
  }
  if (message.id === "server-call" && waiting) {
    process.stdout.write(JSON.stringify({ id: waiting.id, result: { received: message.result } }) + "\\n");
  }
});
`);
    await chmod(executable, 0o700);

    const server = new CodexAppServer(executable, join(directory, "home"), join(directory, "process-home"), directory, 1_000);
    const received: unknown[] = [];
    server.onServerRequest((message) => {
      received.push(message.params);
      return { decision: "approve" };
    });

    try {
      await server.start();
      const result = await server.request("roundtrip", { value: 7 });

      expect(result).toEqual({ received: { decision: "approve" } });
      expect(received).toEqual([{ action: "read" }]);
    } finally {
      await server.close();
    }
  });

  it("retires malformed app-server output and starts a fresh child on the next call", async () => {
    const directory = await mkdtemp(join(tmpdir(), "windline-codex-rpc-malformed-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "transport-scenario.json"), JSON.stringify({ mode: "malformed-first" }));
    const executable = await transportExecutable(directory);
    const server = new CodexAppServer(executable, join(directory, "codex-home"), join(directory, "process-home"), directory, 500);

    let error: unknown;
    try { await server.start(); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ inferenceError: { code: "provider_unavailable", retryable: true } });

    try {
      await server.start();
      expect(await server.request("ping")).toEqual({ processIndex: 2 });
      expect(await readFile(join(directory, "transport-count"), "utf8")).toBe("2");
    } finally {
      await server.close();
    }
  });

  it("treats stdout EOF as a failed process and prevents old-process events from reaching listeners", async () => {
    const directory = await mkdtemp(join(tmpdir(), "windline-codex-rpc-eof-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "transport-scenario.json"), JSON.stringify({ mode: "stdout-eof-first" }));
    const executable = await transportExecutable(directory);
    const server = new CodexAppServer(executable, join(directory, "codex-home"), join(directory, "process-home"), directory, 500);
    const processErrors: unknown[] = [];
    server.onMessage((message) => { if (message.method === "$process/error") processErrors.push(message); });

    try {
      await server.start();
      await new Promise((resolve) => setTimeout(resolve, 60));
      let error: unknown;
      try { await server.request("ping"); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ inferenceError: { code: "provider_unavailable", retryable: true } });
      expect(processErrors).toHaveLength(1);
      await server.start();
      expect(await server.request("ping")).toEqual({ processIndex: 2 });
      expect(processErrors).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("retires a child after a stdin write failure and starts a new process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "windline-codex-rpc-retry-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "transport-scenario.json"), JSON.stringify({}));
    const executable = await transportExecutable(directory);
    const server = new CodexAppServer(executable, join(directory, "codex-home"), join(directory, "process-home"), directory, 500);

    try {
      await server.start();
      const child = (server as unknown as { child: { stdin: { write: (...args: any[]) => unknown } } }).child;
      child.stdin.write = ((_data: unknown, callback?: (error?: Error | null) => void) => {
        queueMicrotask(() => callback?.(new Error("fixture stdin write failed")));
        return false;
      }) as typeof child.stdin.write;
      let stdinError: unknown;
      try { await server.request("ping"); } catch (caught) { stdinError = caught; }
      expect(stdinError).toMatchObject({ inferenceError: { code: "provider_unavailable", retryable: true } });
      await server.start();
      expect(await server.request("ping")).toEqual({ processIndex: 2 });
    } finally {
      await server.close();
    }
  });

  it("maps serverShuttingDown to retryable provider_unavailable and respawns", async () => {
    const directory = await mkdtemp(join(tmpdir(), "windline-codex-rpc-shutdown-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "transport-scenario.json"), JSON.stringify({ mode: "server-shutting-down-first" }));
    const executable = await transportExecutable(directory);
    const server = new CodexAppServer(executable, join(directory, "codex-home"), join(directory, "process-home"), directory, 500);

    try {
      await server.start();
      let error: unknown;
      try { await server.request("retry"); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ inferenceError: { code: "provider_unavailable", retryable: true } });
      await server.start();
      expect(await server.request("retry")).toEqual({ processIndex: 2 });
    } finally {
      await server.close();
    }
  });
});

async function transportExecutable(directory: string): Promise<string> {
  const executable = join(directory, "fake-codex");
  const fixture = pathToFileURL(join(import.meta.dir, "fixtures/fake-transport.mjs")).href;
  await writeFile(executable, `#!/usr/bin/env node\nimport(${JSON.stringify(fixture)});\n`);
  await chmod(executable, 0o700);
  return executable;
}
