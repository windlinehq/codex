import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

    const server = new CodexAppServer(executable, join(directory, "home"), directory, undefined, 1_000);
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
});
