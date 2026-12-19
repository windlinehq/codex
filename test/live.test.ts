import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it } from "bun:test";
import { settingsPermissions, type SettingsResult } from "@windline/sdk";
import { callScope } from "./fixtures/probe-state.js";
import { createHarness, entry, handoff, type TestHarness } from "./fixtures/harness.js";

const cliPath = process.env.WINDLINE_CODEX_CLI ?? process.env.PATH?.split(delimiter)
  .map((directory) => join(directory, process.platform === "win32" ? "codex.exe" : "codex"))
  .find((candidate) => existsSync(candidate)) ?? "";

type RecordedRequest = {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
};

type ProtocolRecord = { direction: string; message: Record<string, unknown> };

function developerMessages(body: RecordedRequest["body"]): string {
  return JSON.stringify(Array.isArray(body.input) ? body.input.filter(item => item.role === "developer") : []);
}

function namedObjects(value: unknown, name: string, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) namedObjects(item, name, found);
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (object.name === name) found.push(object);
    for (const item of Object.values(object)) namedObjects(item, name, found);
  }
  return found;
}

function objectNames(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) objectNames(item, found);
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (typeof object.name === "string") found.push(object.name);
    for (const item of Object.values(object)) objectNames(item, found);
  }
  return found;
}

function additionalToolNames(value: unknown, namespace = "", found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) additionalToolNames(item, namespace, found);
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (object.type === "additional_tools") {
      additionalToolNames(object.tools, namespace, found);
    } else if (object.type === "namespace" && typeof object.name === "string") {
      additionalToolNames(object.tools, object.name, found);
    } else if ((object.type === "function" || object.type === "custom") && typeof object.name === "string") {
      found.push(namespace === "clock" ? `${namespace}/${object.name}` : object.name);
    }
  }
  return found;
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

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function makeCodexWrapper(options: {
  root: string;
  tracePath: string;
  cliPath: string;
  apiUrl: string;
}): Promise<string> {
  const wrapperPath = join(options.root, "codex-app-server-wrapper.mjs");
  const configOverrides = [
    'model_provider="windline-local"',
    'model_providers.windline-local.name="Windline offline fixture"',
    `model_providers.windline-local.base_url=${JSON.stringify(`${options.apiUrl}/v1`)}`,
    'model_providers.windline-local.wire_api="responses"',
    "model_providers.windline-local.requires_openai_auth=false",
    "model_providers.windline-local.request_max_retries=0",
    "model_providers.windline-local.stream_max_retries=0",
    "check_for_update_on_startup=false",
    "features.responses_websockets=false",
    "analytics.enabled=false",
  ];
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const cliPath = ${JSON.stringify(options.cliPath)};
const tracePath = ${JSON.stringify(options.tracePath)};
const configOverrides = ${JSON.stringify(configOverrides)}.flatMap((value) => ["-c", value]);
const child = spawn(cliPath, [...process.argv.slice(2), ...(process.argv[2] === "app-server" ? configOverrides : [])], {
  cwd: process.cwd(),
  env: { ...process.env, CODEX_DISABLE_TELEMETRY: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

function recordLines(direction) {
  let pending = "";
  const record = (chunk) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { message = { raw: line }; }
      appendFileSync(tracePath, JSON.stringify({ direction, message }) + "\\n");
    }
  };
  record.flush = () => {
    if (!pending.trim()) return;
    let message;
    try { message = JSON.parse(pending); } catch { message = { raw: pending }; }
    appendFileSync(tracePath, JSON.stringify({ direction, message }) + "\\n");
    pending = "";
  };
  return record;
}

const recordClient = recordLines("client");
const recordServer = recordLines("server");
process.stdin.on("data", (chunk) => {
  recordClient(chunk);
  if (!child.stdin.write(chunk)) process.stdin.pause();
});
child.stdin.on("drain", () => process.stdin.resume());
process.stdin.on("end", () => child.stdin.end());
process.stdin.on("error", () => child.stdin.destroy());
child.stdout.on("data", (chunk) => {
  recordServer(chunk);
  if (!process.stdout.write(chunk)) child.stdout.pause();
});
process.stdout.on("drain", () => child.stdout.resume());
child.stderr.pipe(process.stderr);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  process.stderr.write(String(error) + "\\n");
  process.exitCode = 1;
});
child.on("close", (code, signal) => {
  process.stdin.destroy();
  recordClient.flush();
  recordServer.flush();
  process.exitCode = code ?? (signal ? 1 : 0);
});
`;
  await writeFile(wrapperPath, script);
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

const liveTest = cliPath ? it : it.skip;

liveTest("drives the plugin through the installed app-server and local Responses API", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-live-"));
  const tracePath = join(root, "app-server.ndjson");
  const requests: RecordedRequest[] = [];
  let harness: TestHarness | undefined;
  await writeFile(tracePath, "");

  let bridgeProbe: string | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch {}
      requests.push({ path: request.url ?? "", headers: request.headers, body });
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("offline fixture only accepts POST /v1/responses");
        return;
      }

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const requestIndex = requests.length - 1;
      const responseId = `resp_windline_offline_${requestIndex + 1}`;
      const output = requestIndex === 0 || bridgeProbe
        ? {
            type: "function_call",
            id: "fc_windline_offline",
            call_id: "call_windline_offline",
            namespace: "windline",
            name: bridgeProbe ?? "windline_offline_lookup",
            arguments: JSON.stringify({ query: "windline" }),
          }
        : {
            type: "message",
            id: `msg_windline_offline_${requestIndex + 1}`,
            role: "assistant",
            content: [{
              type: "output_text",
              text: requestIndex === 1 ? "OFFLINE_OK" : requestIndex === 2 ? "OFFLINE_RESUME_OK" : "OFFLINE_DEFAULT_MODEL_OK",
            }],
          };
      bridgeProbe = undefined;
      const events = [
        { type: "response.created", response: { id: responseId } },
        { type: "response.output_item.done", item: output },
        {
          type: "response.completed",
          response: {
            id: responseId,
            usage: {
              input_tokens: 12,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 2,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 14,
            },
          },
        },
      ];
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });

  try {
    const apiUrl = await listen(server);
    const wrapperPath = await makeCodexWrapper({ root, tracePath, cliPath, apiUrl });
    harness = await createHarness({ codexPath: wrapperPath, pluginConfig: { allowNativeTools: true } });
    harness.enableTestPermissions();
    harness.enableNativeToolsPermission();

    const capabilities = await harness.call("getCapabilities");
    const models = await harness.call("listModels");
    expect(models.length).toBeGreaterThan(0);
    // Keep coverage for the standard Responses tools field and the model
    // Codex selects by default, which can expose additional_tools in input.
    const model = models.find((item: { id: string }) => item.id === "gpt-5.5");
    expect(model).toBeDefined();
    const modelId = model.id as string;
    const defaultModel = models.find((item: { metadata?: Record<string, unknown> }) => item.metadata?.default === true);
    expect(defaultModel).toBeDefined();
    const defaultModelId = defaultModel.id as string;
    expect(model).toMatchObject({ provider: "windline-codex", id: modelId, supportsTools: true });
    expect(capabilities.supportsTools).toBe(true);

    const specification = {
      name: "windline_offline_lookup",
      description: "Look up a fixture record",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    };
    const toolCalls: Array<Record<string, unknown>> = [];
    const firstInput = entry("live-user-1", 1, "user", [{ type: "text", text: "Look up windline." }]);
    const moved = await mkdtemp(join(root, "moved-"));
    const firstRun = await harness.call("run", {
      workspaceDir: root,
      allowNativeTools: true,
      runId: "live-run-1",
      model: modelId,
      handoff: handoff("live-session", [firstInput], "live-user-1", { tools: [specification] }),
    }, {
      tools: {
        list: () => [specification],
        async call(callId: string, name: string, input: unknown) {
          toolCalls.push({ callId, name, input });
          return { content: [{ type: "text", text: "fixture result" }] };
        },
      },
    });
    expect(firstRun).toMatchObject({ reason: "stop", text: "OFFLINE_OK" });

    const firstAssistant = entry("live-assistant-1", 2, "assistant", [{ type: "text", text: firstRun.text }], {
      origin: { provider: "windline-codex", model: modelId, runId: "live-run-1" },
    });
    const secondInput = entry("live-user-2", 3, "user", [{ type: "text", text: "Continue." }]);
    const secondRun = await harness.call("run", {
      allowNativeTools: true,
      workspaceDir: moved,
      runId: "live-run-2",
      model: modelId,
      handoff: handoff("live-session", [firstInput, firstAssistant, secondInput], "live-user-2", { tools: [specification] }),
    }, {
      tools: {
        list: () => [specification],
        async call(callId: string, name: string, input: unknown) {
          toolCalls.push({ callId, name, input });
          return { content: [{ type: "text", text: "fixture result" }] };
        },
      },
    });
    expect(secondRun).toMatchObject({ reason: "stop", text: "OFFLINE_RESUME_OK" });

    const defaultInput = entry("live-default-user", 1, "user", [{ type: "text", text: "Use the default model." }]);
    const defaultRun = await harness.call("run", {
      allowNativeTools: true,
      runId: "live-run-default-model",
      model: defaultModelId,
      handoff: handoff("live-default-session", [defaultInput], "live-default-user"),
    });
    expect(defaultRun).toMatchObject({ reason: "stop", text: "OFFLINE_DEFAULT_MODEL_OK" });

    expect(requests).toHaveLength(4);
    expect(requests.every((item) => item.path === "/v1/responses")).toBe(true);
    expect(requests.slice(0, 3).every((item) => item.body.model === modelId)).toBe(true);
    expect(requests[3]?.body.model).toBe(defaultModelId);
    for (const { body } of requests.slice(0, 3)) {
      const instructions = developerMessages(body);
      expect(instructions).toContain("The Codex sandbox applies only to native Codex tools");
      expect(instructions).toContain("read-only");
      expect(instructions).not.toContain("windline.tool_search");
      expect(body.tools).toContainEqual(expect.objectContaining({
        type: "namespace", name: "windline",
        tools: [expect.objectContaining({ name: specification.name })],
      }));
    }
    expect(developerMessages(requests[3].body)).not.toContain("Windline tools");
    expect(requests.every((item) => item.headers.authorization === undefined)).toBe(true);
    const serializedRequests = JSON.stringify(requests.map((item) => item.body));
    expect(serializedRequests).not.toContain("skills_instructions");
    expect(serializedRequests).not.toContain("<skills_instructions>");

    const protocol = (await readFile(tracePath, "utf8")).split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as ProtocolRecord);
    const clientMessages = protocol.filter((record) => record.direction === "client")
      .map((record) => record.message);
    expect(clientMessages.some((message) => message.method === "initialize")).toBe(true);
    expect(clientMessages.some((message) => message.method === "model/list")).toBe(true);
    expect(clientMessages.filter((message) => message.method === "thread/start")).toHaveLength(2);
    const resumes = clientMessages.filter(message => message.method === "thread/resume");
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.params).toMatchObject({ cwd: moved });
    expect(clientMessages.filter(message => message.method === "turn/start")[1]?.params).toMatchObject({ cwd: moved });
    expect(clientMessages.filter((message) => message.method === "thread/inject_items")).toHaveLength(0);
    expect(clientMessages.filter((message) => message.method === "turn/start")).toHaveLength(3);

    const startParams = clientMessages.find((message) => message.method === "thread/start")?.params as Record<string, unknown>;
    expect(startParams.dynamicTools).toEqual([{
      type: "namespace", name: "windline", description: expect.any(String),
      tools: [{ type: "function", ...specification }],
    }]);

    const exposedTools = namedObjects(requests[0]?.body, specification.name)
      .filter((tool) => tool.description === specification.description);
    const appServerToolRequests = protocol.filter((record) => record.direction === "server" && record.message.method === "item/tool/call");
    const visibleToolNames = objectNames(requests[0]?.body.tools);
    expect(visibleToolNames).toContain("apply_patch");
    expect(visibleToolNames).not.toContain("tool_search");
    expect(visibleToolNames).toEqual(expect.arrayContaining(["exec_command", "write_stdin", "update_plan", "view_image"]));
    expect(requests[0]?.body.tools).toContainEqual(expect.objectContaining({ type: "web_search" }));
    const defaultRequest = requests.find((item) => item.body.model === defaultModelId);
    const defaultInputItems = Array.isArray(defaultRequest?.body.input) ? defaultRequest.body.input : [];
    const additionalTools = defaultInputItems.flatMap((item) =>
      item && typeof item === "object" && (item as Record<string, unknown>).type === "additional_tools"
        ? additionalToolNames(item)
        : [],
    );
    expect(additionalTools).toEqual(expect.arrayContaining([
      "exec",
      "wait",
      "send_message_to_user_async",
      "clock/sleep",
    ]));
    expect(additionalTools).toEqual(expect.arrayContaining(["request_user_input_async", "spawn_agent", "wait_agent"]));
    const reported = capabilities.unmediatedNativeTools.map((tool: { name: string }) => tool.name);
    expect(reported).toEqual(expect.arrayContaining([...additionalTools, "exec_command", "view_image", "web_search"]));
    if (!exposedTools.length) {
      const body = requests[0]?.body;
      const appServerRequestSummary = protocol.filter((record) => record.direction === "client")
        .map((record) => record.message)
        .filter((message) => ["thread/start", "turn/start"].includes(String(message.method)))
        .map((message) => {
          const params = message.params as Record<string, unknown>;
          return {
            method: message.method,
            dynamicToolNames: objectNames(params?.dynamicTools),
            ...(typeof params?.sandbox === "string" ? { sandbox: params.sandbox } : {}),
            ...(params?.sandboxPolicy ? { sandboxPolicy: params.sandboxPolicy } : {}),
            ...(Array.isArray(params?.input) ? { inputCount: params.input.length } : {}),
          };
        });
      throw new Error(`Codex reports supportsTools=${capabilities.supportsTools}, but the installed app-server did not expose ${specification.name} in the Responses API request body. App-server item/tool/call requests: ${appServerToolRequests.length}; Windline bridge calls: ${toolCalls.length}; request keys: ${JSON.stringify(Object.keys(body ?? {}))}; top-level tool names: ${JSON.stringify(objectNames(body?.tools))}; app-server requests: ${JSON.stringify(appServerRequestSummary)}`);
    }
    expect(exposedTools).toHaveLength(1);
    expect(exposedTools[0]).toMatchObject({
      type: "function",
      name: specification.name,
      description: specification.description,
      parameters: specification.inputSchema,
    });
    if (toolCalls.length === 0) {
      const apiMessages = requests.map((item) => ({
        model: item.body.model,
        toolNames: objectNames(item.body.tools),
        tool_choice: item.body.tool_choice,
      }));
      const appServerItems = protocol.filter((record) => record.direction === "server")
        .map((record) => record.message)
        .filter((message) => ["item/started", "item/completed", "item/tool/call"].includes(String(message.method)))
        .map((message) => ({ method: message.method, itemType: (message.params as Record<string, any>)?.item?.type }));
      throw new Error(`Codex sent the dynamic tool but did not invoke it. Responses requests: ${JSON.stringify(apiMessages)}; app-server item types: ${JSON.stringify(appServerItems)}`);
    }
    expect(toolCalls).toEqual([{
      callId: "call_windline_offline",
      name: "windline_offline_lookup",
      input: { query: "windline" },
    }]);

    await harness.dispose();
    harness = await createHarness({ codexPath: wrapperPath, pluginConfig: { allowNativeTools: true, disabledTools: ["shell","web_search","view_image","subagents","update_plan","request_user_input","clock/sleep"] } });
    harness.enableTestPermissions();
    harness.enableNativeToolsPermission();
    const disabledRun = await harness.call("run", {
      allowNativeTools: true,
      runId: "live-run-disabled-sleep",
      model: defaultModelId,
      handoff: handoff("live-disabled-session", [defaultInput], "live-default-user"),
    });
    expect(disabledRun.reason).toBe("stop");
    const input = requests.at(-1)?.body.input;
    const remaining = Array.isArray(input) ? input.flatMap((item) =>
      item?.type === "additional_tools" ? additionalToolNames(item) : []) : [];
    expect(remaining).not.toContain("spawn_agent");
    expect(remaining).not.toContain("list_agent_models");
    expect(remaining).not.toContain("request_user_input_async");
    const disabledStandard = await harness.call("run", {
      allowNativeTools: true,
      runId: "live-run-disabled-standard",
      model: modelId,
      handoff: handoff("live-disabled-standard", [defaultInput], "live-default-user"),
    });
    expect(disabledStandard.reason).toBe("stop");
    const restricted = requests.at(-1)?.body.tools;
    expect(objectNames(restricted)).toEqual(["apply_patch"]);
    expect(restricted).not.toContainEqual(expect.objectContaining({ type: "web_search" }));
    expect(remaining).toContain("exec");
    expect(remaining).not.toContain("clock/sleep");

    await harness.dispose();
    harness = await createHarness({
      codexPath: wrapperPath, pluginConfig: { allowNativeTools: true, disabledTools: ["exec_command", "subagents"] },
    });
    harness.enableTestPermissions();
    harness.enableNativeToolsPermission();
    const mixed = await harness.call("run", {
      allowNativeTools: true, runId: "mixed", model: modelId,
      handoff: handoff("mixed-session", [defaultInput], "live-default-user"),
    });
    expect(mixed.reason).toBe("stop");
    const mixedTools = objectNames(requests.at(-1)?.body.tools);
    expect(mixedTools).toContain("view_image");
    expect(mixedTools).toContain("update_plan");
    expect(mixedTools).not.toContain("exec_command");
    expect(mixedTools).not.toContain("write_stdin");
    expect(mixedTools).not.toContain("list_agent_models");
    const optedOut = await harness.call("run", {
      allowNativeTools: false, runId: "no-native", model: modelId,
      handoff: handoff("no-native-session", [defaultInput], "live-default-user"),
    });
    expect(optedOut.reason).toBe("stop");
    expect(objectNames(requests.at(-1)?.body.tools)).toEqual(["apply_patch"]);

    await harness.dispose();
    harness = await createHarness({ codexPath: wrapperPath, pluginConfig: { disableCodexTools: true, allowNativeTools: true } });
    harness.enableTestPermissions();
    const restrictedCapabilities = await harness.call("getCapabilities");
    expect(restrictedCapabilities).toMatchObject({
      canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
    });
    expect(restrictedCapabilities.runBlockedReason).toBeUndefined();
    const bundled = await harness.call("listModels");
    expect(bundled.length).toBeGreaterThan(0);
    const windlineTools = ["read", "shell", "tool_search", "tool_call"].map(name => ({ ...specification, name }));
    const calls: string[] = [];
    for (const { id } of bundled) {
      const before = requests.length;
      bridgeProbe = "read";
      const result = await harness.call("run", {
        model: id, runId: "windlineTools-" + id,
        handoff: handoff("windlineTools-" + id, [defaultInput], "live-default-user", { tools: windlineTools }),
      }, { tools: {
        list: () => windlineTools,
        async call(_callId: string, name: string) {
          calls.push(name);
          return { content: [{ type: "text", text: "fixture result" }] };
        },
      } });
      expect(result.reason).toBe("stop");
      expect(requests.length).toBeGreaterThan(before);
      for (const { body } of requests.slice(before)) {
        const instructions = developerMessages(body);
        expect(instructions).not.toContain("<permissions instructions>");
        expect(instructions).toContain("All available tools are Windline tools");
        expect(instructions).toContain("windline.tool_search and windline.tool_call only for deferred tools");
        const extra = Array.isArray(body.input) ? body.input.filter(item => item.type === "additional_tools") : [];
        const visible = [...(Array.isArray(body.tools) ? body.tools : []), ...extra.flatMap(item => item.tools)];
        expect(visible.map(tool => [tool.type, tool.name])).toEqual([["namespace", "windline"]]);
        expect(visible[0].tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["read", "shell", "tool_call", "tool_search"]);
      }
    }
    expect(calls).toEqual(bundled.map(() => "read"));
    harness.enableNativeToolsPermission();
    const invalid = await harness.call("run", {
      allowNativeTools: true, model: modelId, runId: "cannot-override",
      handoff: handoff("cannot-override", [defaultInput], "live-default-user"),
    });
    expect(invalid.error?.code).toBe("permission_denied");
    const empty = await harness.call("run", {
      model: defaultModelId, runId: "no-tools",
      handoff: handoff("no-tools", [defaultInput], "live-default-user"),
    });
    expect(empty.reason).toBe("stop");
    expect(developerMessages(requests.at(-1)!.body)).not.toContain("Windline tools");
    expect(requests.at(-1)?.body.tools ?? []).toEqual([]);
    expect(additionalToolNames(requests.at(-1)?.body.input)).toEqual([]);

    const { core } = harness;
    const plugin = "windline-codex";
    const permissions = [settingsPermissions.read(plugin), settingsPermissions.write(plugin)];
    for (const permission of permissions) core.permissions.grantUserPermission("root", permission);
    const { delegation } = core.tokens.signDelegation({ token: core.getRootCliToken(), plugin, permissions });
    const opened = await callScope("settings@1", plugin, "open", { delegation }) as SettingsResult;
    if (!opened.ok) throw new Error(opened.code);
    let snapshot = opened.snapshot;
    async function toggle(disabled: boolean) {
      const response = await callScope("settings@1", plugin, "change", {
        delegation, sessionId: snapshot.sessionId, revision: snapshot.revision,
        inputId: "disableCodexTools", mode: "live", op: "set", value: disabled,
      }) as SettingsResult;
      if (!response.ok) throw new Error(response.code);
      snapshot = response.snapshot;
    }

    // Change the setting in the middle of a tool call. The next request of
    // this same turn must still use the original catalog.
    bridgeProbe = "tool_search";
    const beforeToggle = requests.length;
    const active = await harness.call("run", {
      model: modelId, runId: "toggle",
      handoff: handoff("toggle", [defaultInput], "live-default-user", { tools: windlineTools }),
    }, { tools: {
      list: () => windlineTools,
      async call() {
        await toggle(false);
        return { content: [{ type: "text", text: "done" }] };
      },
    } });
    expect(active.reason).toBe("stop");
    expect(requests.length - beforeToggle).toBe(2);
    expect(objectNames(requests.at(-1)?.body.tools).sort()).toEqual(["read", "shell", "tool_call", "tool_search", "windline"]);
    expect((await harness.call("getCapabilities")).nativeToolsDisabled).toBe(false);
    // Verify the tools actually sent to the local Responses fixture, including
    // groups that share one switch, after a settings-driven server change.
    const session = { delegation, sessionId: snapshot.sessionId };
    for (const inputId of ["native.shell", "native.subagents", "native.view_image"]) {
      const changed = await callScope("settings@1", plugin, "change", {
        ...session, revision: snapshot.revision, inputId, mode: "configured", op: "set", value: false,
      }) as SettingsResult;
      if (!changed.ok) throw new Error(changed.code);
      snapshot = changed.snapshot;
    }
    const saved = await callScope("settings@1", plugin, "save", { ...session, revision: snapshot.revision }) as SettingsResult;
    if (!saved.ok) throw new Error(saved.code);
    snapshot = saved.snapshot;
    for (const disabled of [false, true]) {
      if (disabled) await toggle(true);
      const result = await harness.call("run", {
        model: modelId, runId: "after-switch-" + disabled, allowNativeTools: !disabled,
        handoff: handoff("after-switch-" + disabled, [defaultInput], "live-default-user"),
      });
      expect(result.reason).toBe("stop");
      const names = objectNames(requests.at(-1)?.body.tools);
      expect(names.includes("apply_patch")).toBe(!disabled);
      expect(names.includes("update_plan")).toBe(!disabled);
      for (const name of ["exec_command", "write_stdin", "spawn_agent", "view_image"]) {
        expect(names).not.toContain(name);
      }
    }
  } finally {
    await harness?.dispose();
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
