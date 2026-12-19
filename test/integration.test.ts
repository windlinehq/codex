import { afterEach, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { createHarness, entry, handoff, waitFor, type TestHarness } from "./fixtures/harness.js";

const active: TestHarness[] = [];

afterEach(async () => {
  for (const harness of active.splice(0)) await harness.dispose();
});

async function start(options: Parameters<typeof createHarness>[0] = {}): Promise<TestHarness> {
  const harness = await createHarness(options);
  harness.enableTestPermissions();
  active.push(harness);
  return harness;
}

function inputMessage(id = "user-1", text = "hello") {
  return entry(id, 1, "user", [{ type: "text", text }]);
}

function runRequest(overrides: Record<string, unknown> = {}) {
  return {
    runId: "run-1",
    model: "gpt-5.2",
    messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    ...overrides,
  };
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs = 1200) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ status: "resolved" as const, value }),
        (error) => ({ status: "rejected" as const, error }),
      ),
      new Promise<{ status: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function expectFailedCompactToDropCache(
  label: string,
  compactScenario: Record<string, unknown>,
  abortCompact = false,
  pluginConfig: Record<string, string | boolean | number> = {},
): Promise<void> {
  const harness = await start({ scenario: { compact: compactScenario, turns: [{}, {}] }, pluginConfig });
  const sessionId = `session-compact-failure-${label}`;
  const first = inputMessage(`compact-first-${label}`, "first turn");
  const initial = await harness.call("run", runRequest({
    runId: `compact-initial-${label}`,
    messages: undefined,
    handoff: handoff(sessionId, [first], first.id),
  }));
  expect(initial.reason).toBe("stop");

  const betweenTurns = handoff(sessionId, [first], first.id) as Record<string, unknown>;
  delete betweenTurns.input;
  const controller = new AbortController();
  const compacting = harness.call("compact", {
    handoff: betweenTurns,
    model: "gpt-5.2",
    trigger: "manual",
  }, { signal: controller.signal });
  const outcomePromise = settleWithin(compacting);
  await waitFor(async () => (await harness.readLog()).some((item) =>
    item.direction === "server-result" && item.message.kind === "compact-start",
  ));
  if (abortCompact) controller.abort();

  const outcome = await outcomePromise;
  expect(outcome.status).toBe("rejected");
  if (outcome.status !== "rejected") return;

  const next = entry(`compact-next-${label}`, 2, "user", [{ type: "text", text: "next turn" }]);
  const resumed = await harness.call("run", runRequest({
    runId: `compact-next-run-${label}`,
    messages: undefined,
    handoff: handoff(sessionId, [first, next], next.id),
  }));
  expect(resumed.reason).toBe("stop");
  expect((await harness.requests("thread/start"))).toHaveLength(2);
}

describe("windline-codex app-server integration", () => {
  it("registers through Core, initializes the isolated CLI, and pages the model catalog", async () => {
    const harness = await start({ withAgent: true });

    expect(harness.core.providers("inference@1")).toContain("windline-codex");
    expect(harness.core.plugins.map((plugin) => plugin.manifest.name)).toContain("windline-codex");

    const capabilities = await harness.call("getCapabilities");
    const beforeModelListing = await harness.readLog();
    expect(beforeModelListing.filter((item) => item.direction === "meta" || item.direction === "client")).toHaveLength(0);
    const models = await harness.call("listModels");

    expect(capabilities).toMatchObject({
      provider: "windline-codex",
      supportsStreaming: true,
      supportsTools: true,
      triggersOwnCompaction: true,
      exposesCompactionBoundary: false,
      supportsNativeCompaction: true,
      canDisableNativeTools: false,
    });
    expect(capabilities.unmediatedNativeTools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "apply_patch", canDisable: false, enabledByDefault: true }),
    ]));
    expect(models.map((model: { id: string }) => model.id)).toEqual(["gpt-5.2", "gpt-5.1"]);
    expect(models[0]).toMatchObject({
      provider: "windline-codex",
      id: "gpt-5.2",
      supportsTools: true,
      supportsFast: true,
      metadata: { visibility: "list", hidden: false },
      efforts: expect.arrayContaining(["low", "medium", "high", "xhigh"]),
    });

    // windline-agent consumes the same catalog through inference@1 and tags each
    // returned model with its provider, exercising the actual Core scope bridge.
    const agentModels = await harness.callAgent("listModels");
    expect(agentModels.map((model: { provider: string; id: string }) => `${model.provider}/${model.id}`)).toEqual([
      "windline-codex/gpt-5.1",
      "windline-codex/gpt-5.2",
    ]);

    const log = await harness.readLog();
    const launch = log.find((entry) => entry.direction === "meta")?.message as {
      args: string[];
      codexHome: string;
    };
    expect(launch.args).toContain("app-server");
    expect(launch.args).toContain("--listen");
    expect(launch.args).toContain("stdio://");
    expect(launch.codexHome).toBe(harness.codexHome);
    expect(launch.codexHome.startsWith(`${harness.home}/data/windline-codex/`)).toBe(true);
    expect(await readFile(`${harness.codexHome}/config.toml`, "utf8")).toContain("view_image = false");

    const messages = log.filter((item) => item.direction === "client").map((item) => item.message);
    expect(messages[0].method).toBe("initialize");
    expect(messages[0].params).toMatchObject({
      clientInfo: { name: expect.any(String), version: expect.any(String) },
      capabilities: { experimentalApi: true },
    });
    expect(messages.some((message) => message.method === "initialized")).toBe(true);
    expect(messages.some((message) => message.method === "account/read")).toBe(true);
    expect(messages.filter((message) => message.method === "model/list")).toHaveLength(2);
    expect((messages.find((message) => message.method === "model/list")?.params as Record<string, unknown>).cursor).toBeUndefined();
    expect(messages.some((message) => message.jsonrpc !== undefined)).toBe(false);
  });

  it("preserves upstream model visibility metadata without inferring visibility from model names", async () => {
    const harness = await start({
      withAgent: true,
      scenario: {
        models: [
          { id: "auto-review", displayName: "Auto Review", hidden: true },
          { id: "reserve", displayName: "Reserve", hidden: true },
          { id: "unlisted-by-visibility", displayName: "Unlisted", visibility: "none" },
          { id: "visible-model", displayName: "Visible model", visibility: "list" },
        ],
      },
    });

    const models = await harness.call("listModels") as Array<{ id: string; metadata?: Record<string, unknown> }>;
    expect(models.map(({ id }) => id)).toEqual(["auto-review", "reserve", "unlisted-by-visibility", "visible-model"]);
    expect(models.map(({ id, metadata }) => [id, metadata?.visibility, metadata?.hidden])).toEqual([
      ["auto-review", "hide", true],
      ["reserve", "hide", true],
      ["unlisted-by-visibility", "none", true],
      ["visible-model", "list", false],
    ]);

    const agentModels = await harness.callAgent("listModels") as Array<{ id: string; metadata?: Record<string, unknown> }>;
    expect(agentModels.map(({ id, metadata }) => [id, metadata?.visibility])).toEqual([
      ["auto-review", "hide"],
      ["reserve", "hide"],
      ["unlisted-by-visibility", "none"],
      ["visible-model", "list"],
    ]);
  });

  it("streams deltas, bridges dynamic tools, passes effort and fast tier, and declines unexpected native approvals", async () => {
    const harness = await start({
      scenario: {
        turns: [{
          approval: {},
          toolCall: { callId: "call-42", name: "lookup", input: { query: "windline" } },
          reasoningDeltas: ["checking ", "the fixture"],
          textDeltas: ["safe ", "answer"],
          usage: { inputTokens: 18, outputTokens: 4, cachedInputTokens: 3, reasoningOutputTokens: 2 },
        }],
      },
    });
    const specification = {
      name: "lookup",
      description: "Look up a fixture record",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    };
    const events: Array<Record<string, unknown>> = [];
    const toolCalls: unknown[] = [];
    const result = await harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-tools", [inputMessage()], "user-1", { tools: [specification] }),
      effort: "xhigh",
      fast: true,
    }), {
      tools: {
        list: () => [specification],
        async call(callId: string, name: string, input: unknown, signal: AbortSignal) {
          toolCalls.push({ callId, name, input, aborted: signal.aborted });
          return { content: [{ type: "text", text: "fixture says yes" }] };
        },
      },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    expect(result).toMatchObject({ reason: "stop", text: "safe answer", reasoning: "checking the fixture" });
    expect(result.usage).toMatchObject({
      inputTokens: 18,
      outputTokens: 4,
      reasoningTokens: 2,
      cacheReadTokens: 3,
      contextTokens: 22,
      contextWindow: 128000,
    });
    expect(events.filter((event) => event.type === "text_delta").map((event) => event.text).join("")).toBe("safe answer");
    expect(events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("")).toBe("checking the fixture");
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(toolCalls).toEqual([{ callId: "call-42", name: "lookup", input: { query: "windline" }, aborted: false }]);

    const requests = await harness.requests();
    const threadStart = requests.find((message) => message.method === "thread/start");
    expect(threadStart?.params).toMatchObject({
      dynamicTools: [{
        type: "namespace", name: "windline",
        tools: [{ type: "function", ...specification }],
      }],
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
    });
    const turnStart = requests.find((message) => message.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      effort: "xhigh",
      serviceTierForTurn: "fast",
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly" },
    });

    const approval = (await harness.readLog()).find((item) => item.direction === "server" &&
      item.message.method === "item/commandExecution/requestApproval");
    const approvalReply = requests.find((message) => message.id === approval?.message.id);
    expect(approvalReply?.result).toMatchObject({ decision: "decline" });
    const toolReply = requests.find((message) => message.id !== approval?.message.id && message.result !== undefined);
    expect(toolReply).toBeDefined();
    expect(JSON.stringify(toolReply?.result)).toContain("fixture says yes");
  });

  it("forwards Codex native approval prompts and grants only requested turn permissions", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true },
      scenario: {
        turns: [
          { approval: { params: {
            command: ["curl", "--token", "fixture-secret", "API_TOKEN=env-secret", "https://user:pass@api.example.test/?api_key=query-secret"],
            cwd: "/workspace",
            reason: "needs shell access",
            networkApprovalContext: { host: "api.example.test", port: 443, apiKey: "context-secret" },
            additionalPermissions: { network: { host: "api.example.test" } },
          } } },
          { approval: {
            method: "item/fileChange/requestApproval",
            item: { id: "approval-item", type: "fileChange", changes: [{ path: "/workspace/out.txt" }] },
            params: { grantRoot: "/workspace", reason: "write output" },
          } },
          { approval: { method: "item/permissions/requestApproval", params: { permissions: { network: { host: "example.test" } }, reason: "fetch data" } } },
        ],
      },
    });
    harness.enableNativeToolsPermission();
    const approvals: Array<{ prompt: string; toolCallId?: string; metadata?: Record<string, unknown> }> = [];
    const requestApproval = async (request: typeof approvals[number]) => {
      approvals.push(request);
      return true;
    };

    for (let i = 0; i < 3; i++) {
      const result = await harness.call("run", runRequest({ runId: `approved-${i}`, allowNativeTools: true }), { requestApproval });
      expect(result.reason).toBe("stop");
    }

    expect(approvals).toHaveLength(3);
    expect(approvals[0].prompt).toContain('Command: ["curl","--token","[REDACTED]","API_TOKEN=[REDACTED]","https://[REDACTED]@api.example.test/?api_key=[REDACTED]"]');
    expect(approvals[0].prompt).not.toContain("fixture-secret");
    expect(approvals[0].prompt).not.toContain("env-secret");
    expect(approvals[0].prompt).not.toContain("query-secret");
    expect(approvals[0].prompt).not.toContain("context-secret");
    expect(approvals[0].prompt).toContain("Working directory: /workspace");
    expect(approvals[0].prompt).toContain("Network approval context: {\"host\":\"api.example.test\",\"port\":443}");
    expect(approvals[0].prompt).toContain("Additional permissions: {\"network\":{\"host\":\"api.example.test\"}}");
    expect(approvals[0].prompt).toContain("Approval applies to this request only");
    expect(approvals[1].prompt).toContain("Requested path: /workspace");
    expect(approvals[1].prompt).toContain('Affected files: ["/workspace/out.txt"]');
    expect(approvals[2].prompt).toContain("any additional permission grant is limited to this turn");
    expect(approvals.every((request) => request.metadata?.scope === "turn")).toBe(true);
    expect(approvals.map((request) => request.metadata?.nativeTool)).toEqual(["command", "fileChange", "permissions"]);
    expect(approvals[0].metadata).toMatchObject({
      approvalScope: "request",
      command: ["curl", "--token", "[REDACTED]", "API_TOKEN=[REDACTED]", "https://[REDACTED]@api.example.test/?api_key=[REDACTED]"],
      cwd: "/workspace",
      networkApprovalContext: { host: "api.example.test", port: 443 },
      additionalPermissions: { network: { host: "api.example.test" } },
    });
    expect(approvals[1].metadata).toMatchObject({ approvalScope: "request", grantRoot: "/workspace", affectedFiles: ["/workspace/out.txt"] });
    expect(approvals[2].metadata).toMatchObject({
      approvalScope: "request",
      permissions: { network: { host: "example.test" } },
    });
    expect(JSON.stringify(approvals.map((request) => request.metadata))).not.toContain("fixture-secret");
    expect(JSON.stringify(approvals.map((request) => request.metadata))).not.toContain("env-secret");
    expect(JSON.stringify(approvals.map((request) => request.metadata))).not.toContain("query-secret");
    expect(JSON.stringify(approvals.map((request) => request.metadata))).not.toContain("context-secret");

    const log = await harness.readLog();
    const approvalRequests = log.filter((item) => item.direction === "server" && String(item.message.method).endsWith("requestApproval"));
    const replies = approvalRequests.map((approval) => log.find((item) => item.direction === "client" && item.message.id === approval.message.id)?.message.result);
    expect(replies[0]).toEqual({ decision: "accept" });
    expect(replies[1]).toEqual({ decision: "accept" });
    expect(replies[2]).toEqual({ permissions: { network: { host: "example.test" } }, scope: "turn" });
  });

  it("shows the end of long commands and marks any omitted text", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true },
      scenario: { turns: [{ approval: { params: { command: `echo ${"x".repeat(5000)} && echo final` } } }] },
    });
    harness.enableNativeToolsPermission();
    let prompt = "";
    await harness.call("run", runRequest({ allowNativeTools: true }), {
      requestApproval: async (request: { prompt: string }) => { prompt = request.prompt; return false; },
    });
    expect(prompt).toContain("characters omitted");
    expect(prompt).toContain("&& echo final");
  });

  it("forwards nullable file-change fields and network-only approvals from the app-server", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true },
      scenario: { turns: [
        { approval: {
          method: "item/fileChange/requestApproval",
          item: { id: "approval-item", type: "fileChange", changes: [{ path: "/workspace/new.txt" }] },
          params: { grantRoot: null, reason: null },
        } },
        { approval: { params: {
          command: null, cwd: null, networkApprovalContext: { host: "api.example.test", protocol: "https" },
        } } },
      ] },
    });
    harness.enableNativeToolsPermission();
    const asked: unknown[] = [];
    for (const runId of ["patch", "network"]) {
      await harness.call("run", runRequest({ runId, allowNativeTools: true }), {
        requestApproval: async (request: { metadata?: Record<string, unknown> }) => { asked.push(request.metadata); return true; },
      });
    }
    expect(asked).toMatchObject([
      { nativeTool: "fileChange", affectedFiles: ["/workspace/new.txt"] },
      { nativeTool: "network", networkApprovalContext: { host: "api.example.test", protocol: "https" } },
    ]);
  });

  it("declines malformed and stale native approval requests without asking or granting", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true },
      scenario: { turns: [
        { approval: { params: { command: [] } } },
        { approval: {
          method: "item/fileChange/requestApproval",
          params: { grantRoot: "/workspace", reason: "missing file item" },
        } },
        { approval: { method: "item/permissions/requestApproval", params: { permissions: {} } } },
        { approval: { params: { turnId: "stale-turn" } } },
      ] },
    });
    harness.enableNativeToolsPermission();
    const asked: unknown[] = [];
    const requestApproval = async (request: unknown) => {
      asked.push(request);
      return true;
    };

    for (let index = 0; index < 4; index++) {
      await harness.call("run", runRequest({ runId: `invalid-approval-${index}`, allowNativeTools: true }), { requestApproval });
    }

    expect(asked).toHaveLength(0);
    const replies = (await harness.readLog()).filter((entry) => entry.direction === "server-result" && entry.message.kind === "approval");
    expect(replies.map((entry) => entry.message.result)).toEqual([
      { decision: "decline" },
      { decision: "decline" },
      { permissions: {}, scope: "turn" },
      { decision: "decline" },
    ]);
  });

  it("applies the selected exclusions to the private profile and capability report", async () => {
    const harness = await start({ pluginConfig: { allowNativeTools: true, disabledTools: ["clock/sleep", "write_stdin", "spawn_agent"] } });
    const capabilities = await harness.call("getCapabilities");
    for (const name of ["clock/sleep", "write_stdin", "exec_command", "spawn_agent", "wait_agent"]) {
      expect(capabilities.unmediatedNativeTools).toContainEqual(expect.objectContaining({ name, canDisable: true, enabledByDefault: false }));
    }
    expect(capabilities.unmediatedNativeTools).toContainEqual(expect.objectContaining({ name: "view_image", enabledByDefault: true }));
    expect(Bun.TOML.parse(await readFile(`${harness.codexHome}/config.toml`, "utf8"))).toMatchObject({
      features: { shell_tool: false, sleep_tool: false, view_image: true, multi_agent_v2: false },
      agents: { enabled: false },
      web_search: "cached",
      tools: { update_plan: { enabled: true } },
    });
  });

  it("answers native questions with choices or text and skips secret input", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true },
      scenario: { turns: [{ approval: { method: "item/tool/requestUserInput", params: { questions: [
        { id: "color", question: "Which color?", options: [{ label: "Blue", description: "Cool" }] },
        { id: "title", question: "Title?" },
        { id: "secret", question: "Password?", isSecret: true },
      ] } } }] },
    });
    harness.enableNativeToolsPermission();
    const prompts: unknown[] = [];
    await harness.call("run", runRequest({ allowNativeTools: true }), {
      requestUserInput: async (request: unknown) => {
        prompts.push(request);
        return prompts.length === 1 ? "Blue" : "Example";
      },
    });
    expect(prompts).toEqual([
      { prompt: "Which color?", toolCallId: "approval-item", options: [{ label: "Blue", description: "Cool" }] },
      { prompt: "Title?", toolCallId: "approval-item" },
    ]);
    const reply = (await harness.readLog()).find((entry) => entry.direction === "server-result");
    expect(reply?.message.result).toEqual({ answers: { color: { answers: ["Blue"] }, title: { answers: ["Example"] } } });
  });

  it("declines unexpected shell and question requests when those groups are disabled", async () => {
    const harness = await start({
      pluginConfig: { allowNativeTools: true, disabledTools: ["shell", "request_user_input"] },
      scenario: { turns: [
        { approval: {} },
        { approval: { method: "item/tool/requestUserInput", params: { questions: [{ id: "q", question: "Title?" }] } } },
      ] },
    });
    harness.enableNativeToolsPermission();
    let prompted = false;
    for (const runId of ["shell", "question"]) {
      await harness.call("run", runRequest({ runId, allowNativeTools: true }), {
        requestUserInput: async () => { prompted = true; return "answer"; },
        requestApproval: async () => { prompted = true; return true; },
      });
    }
    expect(prompted).toBe(false);
    const replies = (await harness.readLog()).filter((entry) => entry.direction === "server-result");
    expect(replies.map((entry) => entry.message.result)).toEqual([{ decision: "decline" }, { answers: {} }]);
  });

  it("keeps run outputs and error details private from public Core event hooks", async () => {
    const outputHarness = await start({
      scenario: {
        turns: [{
          compaction: true,
          reasoningDeltas: ["private reasoning"],
          textDeltas: ['{"secret":"private structured output"}'],
          usage: { inputTokens: 12, outputTokens: 7 },
        }],
      },
    });
    const previous = entry("private-history", 1, "user", [{ type: "text", text: "old context" }]);
    const current = entry("private-input", 2, "user", [{ type: "text", text: "return structured output" }]);
    const output = await outputHarness.call("run", runRequest({
      runId: "private-output-run",
      messages: undefined,
      handoff: handoff("session-private-output", [previous, current], current.id),
      effort: "high",
      outputSchema: {
        type: "object",
        properties: { secret: { type: "string" } },
        required: ["secret"],
        additionalProperties: false,
      },
    }));

    expect(output).toMatchObject({
      reason: "stop",
      text: '{"secret":"private structured output"}',
      reasoning: "private reasoning",
      structuredOutput: { secret: "private structured output" },
      compactions: [{ owner: "harness", provider: "windline-codex", summary: null, coversThroughMessageId: "private-history" }],
    });
    const publicRun = outputHarness.eventEnds().find((event) => event.event === "RunStart");
    expect(publicRun?.result).toEqual({
      reason: "stop",
      effortUsed: "high",
      usage: expect.objectContaining({ inputTokens: 12, outputTokens: 7 }),
      compactionCount: 1,
    });
    expect(publicRun?.result).not.toHaveProperty("text");
    expect(publicRun?.result).not.toHaveProperty("reasoning");
    expect(publicRun?.result).not.toHaveProperty("structuredOutput");
    expect(publicRun?.result).not.toHaveProperty("compactions");

    const publicCompaction = outputHarness.eventEnds().find((event) => event.event === "Compaction");
    expect(publicCompaction?.data).toMatchObject({
      owner: "harness",
      provider: "windline-codex",
      coversThroughMessageId: "private-history",
    });
    expect(publicCompaction?.data).not.toHaveProperty("summary");

    const errorHarness = await start({
      scenario: {
        turns: [{
          status: "failed",
          error: {
            message: "private provider error detail",
            codexErrorInfo: "other",
            additionalDetails: null,
            misalignment: null,
          },
        }],
      },
    });
    const failure = await errorHarness.call("run", runRequest({ runId: "private-error-run" }));
    expect(failure).toMatchObject({
      reason: "error",
      error: { code: "provider_error", message: "private provider error detail", providerCode: "other" },
    });
    const publicError = errorHarness.eventEnds().find((event) => event.event === "RunStart")?.result;
    expect(publicError).toEqual({ reason: "error", error: { code: "provider_error", retryable: false } });
    expect(JSON.stringify(publicError)).not.toContain("private provider error detail");
    expect(publicError).not.toHaveProperty("error.message");
    expect(publicError).not.toHaveProperty("error.providerCode");
  });

  it("keeps the read-only sandbox and configured tool exclusions on start, resume, and turn", async () => {
    const harness = await start({ pluginConfig: { allowNativeTools: true, disabledTools: ["view_image", "web_search"] } });
    harness.enableNativeToolsPermission();
    const first = inputMessage("native-user-1", "first");
    const assistant = entry("native-assistant-1", 2, "assistant", [{ type: "text", text: "fixture response" }], {
      origin: { provider: "windline-codex", model: "gpt-5.2", runId: "native-run-1" },
    });
    const second = entry("native-user-2", 3, "user", [{ type: "text", text: "second" }]);

    await harness.call("run", runRequest({
      runId: "native-run-1",
      messages: undefined,
      allowNativeTools: true,
      handoff: handoff("session-native-defaults", [first], first.id),
    }));
    await harness.call("run", runRequest({
      runId: "native-run-2",
      messages: undefined,
      allowNativeTools: true,
      handoff: handoff("session-native-defaults", [first, assistant, second], second.id, {
        previous: {
          provider: "windline-codex",
          model: "gpt-5.2",
          runId: "native-run-1",
          lastEntryId: assistant.id,
          providerChanged: false,
          modelChanged: false,
        },
      }),
    }));

    const requests = await harness.readLog();
    const clientRequests = requests.filter((item) => item.direction === "client").map((item) => item.message);
    const threadStart = clientRequests.find((message) => message.method === "thread/start");
    const threadResume = clientRequests.find((message) => message.method === "thread/resume");
    const turns = clientRequests.filter((message) => message.method === "turn/start");
    for (const thread of [threadStart, threadResume]) {
      expect(thread?.params).toMatchObject({
        sandbox: "read-only", approvalPolicy: "untrusted",
        config: {
          "features.shell_tool": true, "features.view_image": false, web_search: "disabled",
          "agents.enabled": true, "tools.update_plan.enabled": true, "features.sleep_tool": true,
        },
      });
    }
    expect(turns).toHaveLength(2);
    for (const turn of turns) expect(turn.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false } });
  });

  it("applies an explicit workspace-write native sandbox consistently", async () => {
    const harness = await start({ pluginConfig: { allowNativeTools: true, nativeSandbox: "workspace-write" } });
    harness.enableNativeToolsPermission();
    await harness.call("run", runRequest({
      allowNativeTools: true,
      handoff: undefined,
      messages: [{ id: "native-message", role: "user", parts: [{ type: "text", text: "hello" }] }],
    }));

    const threadStart = (await harness.requests("thread/start"))[0];
    const turnStart = (await harness.requests("turn/start"))[0];
    expect(threadStart?.params).toMatchObject({ sandbox: "workspace-write" });
    expect(turnStart?.params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", networkAccess: false } });
  });

  it("resumes a matching handoff and starts fresh after edited history", async () => {
    const harness = await start();
    const first = inputMessage("user-1", "first");
    const assistant = entry("assistant-1", 2, "assistant", [{ type: "text", text: "fixture response" }], {
      origin: { provider: "windline-codex", model: "gpt-5.2", runId: "run-user-1" },
    });
    const second = entry("user-2", 3, "user", [{ type: "text", text: "second" }]);

    await harness.call("run", runRequest({
      runId: "run-user-1",
      messages: undefined,
      workspaceDir: "/original",
      handoff: handoff("session-cache", [first], "user-1"),
    }));
    await harness.call("run", runRequest({
      runId: "run-user-2",
      messages: undefined,
      workspaceDir: "/moved",
      handoff: handoff("session-cache", [first, assistant, second], "user-2", {
        previous: {
          provider: "windline-codex",
          model: "gpt-5.2",
          runId: "run-user-1",
          lastEntryId: "assistant-1",
          providerChanged: false,
          modelChanged: false,
        },
      }),
    }));

    let requests = await harness.requests();
    expect(requests.filter((message) => message.method === "thread/start")).toHaveLength(1);
    expect(requests.filter((message) => message.method === "thread/resume")).toHaveLength(1);
    expect(requests.filter((message) => message.method === "thread/inject_items")).toHaveLength(0);

    expect(requests.find(message => message.method === "thread/resume")?.params).toMatchObject({ cwd: "/moved" });
    expect(requests.filter(message => message.method === "turn/start").at(-1)?.params).toMatchObject({ cwd: "/moved" });
    const edited = { ...first, hash: "changed-hash" };
    const third = entry("user-3", 4, "user", [{ type: "text", text: "third" }]);
    await harness.call("run", runRequest({
      runId: "run-user-3",
      messages: undefined,
      handoff: handoff("session-cache", [edited, assistant, second, third], "user-3"),
    }));
    requests = await harness.requests();
    expect(requests.filter((message) => message.method === "thread/start")).toHaveLength(2);
    expect(requests.filter((message) => message.method === "thread/inject_items").length).toBeGreaterThan(0);
  });

  it("falls back to a fresh thread when native resume fails", async () => {
    const harness = await start({
      scenario: {
        failRequest: {
          method: "thread/resume",
          error: { code: -32001, message: "rollout unavailable" },
        },
      },
    });
    const first = inputMessage();
    const assistant = entry("assistant-1", 2, "assistant", [{ type: "text", text: "fixture response" }], {
      origin: { provider: "windline-codex", model: "gpt-5.2", runId: "run-user-1" },
    });
    await harness.call("run", runRequest({
      runId: "run-user-1",
      messages: undefined,
      handoff: handoff("session-resume-error", [first], "user-1"),
    }));
    const result = await harness.call("run", runRequest({
      runId: "run-user-2",
      messages: undefined,
      handoff: handoff("session-resume-error", [first, assistant, entry("user-2", 3, "user", [{ type: "text", text: "next" }])], "user-2"),
    }));

    expect(result.reason).toBe("stop");
    const requests = await harness.requests();
    expect(requests.filter((message) => message.method === "thread/resume")).toHaveLength(1);
    expect(requests.filter((message) => message.method === "thread/start")).toHaveLength(2);
    expect(requests.filter((message) => message.method === "thread/inject_items").length).toBeGreaterThan(0);
  });

  it("reports opaque native compaction at the last entry it saw and accepts its own marker on resume", async () => {
    const harness = await start();
    const first = inputMessage("before-compact", "known history");
    const assistant = entry("assistant-1", 2, "assistant", [{ type: "text", text: "answer" }], {
      origin: { provider: "windline-codex", model: "gpt-5.2", runId: "run-before-compact" },
    });
    await harness.call("run", runRequest({
      runId: "run-before-compact",
      messages: undefined,
      handoff: handoff("session-compact", [first], "before-compact"),
    }));

    const betweenTurn = handoff("session-compact", [first, assistant], "before-compact") as Record<string, any>;
    delete betweenTurn.input;
    const compact = await harness.call("compact", {
      handoff: betweenTurn,
      model: "gpt-5.2",
      trigger: "manual",
    });
    expect(compact.status).toBe("compacted");
    expect(compact.report).toMatchObject({
      owner: "harness",
      provider: "windline-codex",
      coversThroughMessageId: "assistant-1",
      summary: null,
    });

    const marker = entry("compact-1", 3, "assistant", [{
      type: "compaction",
      owner: "harness",
      provider: "windline-codex",
      summary: null,
      coversThroughMessageId: "assistant-1",
    }], { kind: "compaction" });
    const next = entry("after-compact", 4, "user", [{ type: "text", text: "continue" }]);
    await harness.call("run", runRequest({
      runId: "run-after-compact",
      messages: undefined,
      handoff: handoff("session-compact", [marker, next], "after-compact"),
    }));

    const requests = await harness.requests();
    expect(requests.filter((message) => message.method === "thread/compact/start")).toHaveLength(1);
    expect(requests.filter((message) => message.method === "thread/resume").length).toBeGreaterThanOrEqual(2);
    expect(requests.filter((message) => message.method === "thread/resume").every((message) =>
      (message.params as Record<string, any>)?.config?.["features.view_image"] === false,
    )).toBe(true);
    expect(requests.filter((message) => message.method === "thread/start")).toHaveLength(1);

    const unavailable = await harness.call("compact", {
      handoff: handoff("unknown-session", [first], "before-compact"),
      model: "gpt-5.2",
      trigger: "manual",
      instructions: "write a custom summary",
    });
    expect(unavailable).toEqual({ status: "unavailable" });
  });

  it("rejects failed native compaction after the app-server accepted it and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("failed", { status: "failed", contextCompaction: true });
  });

  it("rejects interrupted native compaction after the app-server accepted it and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("interrupted", { status: "interrupted", contextCompaction: true });
  });

  it("rejects completed native compaction without a contextCompaction item and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("missing-boundary", { status: "completed", contextCompaction: false });
  });

  it("rejects native compaction before mutation when the handoff has no reportable boundary", async () => {
    const harness = await start({ scenario: { turns: [{}] } });
    const sessionId = "session-compact-no-boundary";
    const first = inputMessage("compact-no-boundary-first", "first turn");
    const initial = await harness.call("run", runRequest({
      runId: "compact-no-boundary-initial",
      messages: undefined,
      handoff: handoff(sessionId, [first], first.id),
    }));
    expect(initial.reason).toBe("stop");

    const betweenTurns = handoff(sessionId, [first], first.id) as Record<string, unknown>;
    delete betweenTurns.input;
    const compacted = await harness.call("compact", { handoff: betweenTurns, model: "gpt-5.2", trigger: "manual" });
    expect(compacted.status).toBe("compacted");

    const marker = entry("compact-no-boundary-marker", 2, "assistant", [{
      type: "compaction",
      owner: "harness",
      provider: "windline-codex",
      summary: null,
      coversThroughMessageId: first.id,
    }], { kind: "compaction" });
    const markerOnly = handoff(sessionId, [marker], marker.id) as Record<string, unknown>;
    delete markerOnly.input;
    const attempt = harness.call("compact", { handoff: markerOnly, model: "gpt-5.2", trigger: "manual" });
    const outcome = await settleWithin(attempt);

    expect(outcome.status).toBe("rejected");
    expect(await harness.requests("thread/compact/start")).toHaveLength(1);
  });

  it("rejects non-retrying native compaction errors promptly and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("non-retrying-error", { errorNotification: true, hangAfterError: true });
  });

  it("handles native compaction admission errors before turn/started and drops the ambiguous thread", async () => {
    const harness = await start({
      scenario: { compact: { errorBeforeTurnStarted: true }, turns: [{}, {}] },
      pluginConfig: { interactionTimeoutMs: 1_500 },
    });
    const sessionId = "session-compact-admission-error";
    const first = inputMessage("compact-admission-first", "first turn");
    const initial = await harness.call("run", runRequest({
      runId: "compact-admission-initial",
      messages: undefined,
      handoff: handoff(sessionId, [first], first.id),
    }));
    expect(initial.reason).toBe("stop");

    const betweenTurns = handoff(sessionId, [first], first.id) as Record<string, unknown>;
    delete betweenTurns.input;
    const attempt = harness.call("compact", { handoff: betweenTurns, model: "gpt-5.2", trigger: "manual" });
    const outcome = await settleWithin(attempt, 400);
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") return;
    expect(outcome.error).toMatchObject({ inferenceError: { code: "provider_error" } });

    const next = entry("compact-admission-next", 2, "user", [{ type: "text", text: "next turn" }]);
    const resumed = await harness.call("run", runRequest({
      runId: "compact-admission-next-run",
      messages: undefined,
      handoff: handoff(sessionId, [first, next], next.id),
    }));
    expect(resumed.reason).toBe("stop");
    expect(await harness.requests("thread/start")).toHaveLength(2);
  });

  it("ignores a stale compact admission error from the preceding completed turn", async () => {
    const harness = await start({ scenario: { compact: { staleErrorBeforeTurnStarted: true }, turns: [{}, {}] } });
    const sessionId = "session-compact-stale-error";
    const first = inputMessage("compact-stale-first", "first turn");
    const initial = await harness.call("run", runRequest({
      runId: "compact-stale-initial",
      messages: undefined,
      handoff: handoff(sessionId, [first], first.id),
    }));
    expect(initial.reason).toBe("stop");

    const betweenTurns = handoff(sessionId, [first], first.id) as Record<string, unknown>;
    delete betweenTurns.input;
    const compacted = await harness.call("compact", { handoff: betweenTurns, model: "gpt-5.2", trigger: "manual" });
    expect(compacted.status).toBe("compacted");

    const next = entry("compact-stale-next", 2, "user", [{ type: "text", text: "next turn" }]);
    const resumed = await harness.call("run", runRequest({
      runId: "compact-stale-next-run",
      messages: undefined,
      handoff: handoff(sessionId, [first, next], next.id),
    }));
    expect(resumed.reason).toBe("stop");
    expect(await harness.requests("thread/start")).toHaveLength(1);
  });

  it("times out native compaction promptly and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("timeout", { hang: true }, false, { interactionTimeoutMs: 120 });
  });

  it("cancels accepted native compaction promptly and starts fresh next turn", async () => {
    await expectFailedCompactToDropCache("cancelled", { hang: true }, true);
  });

  it("uses the previous entry as the boundary for an opaque mid-turn compaction", async () => {
    const harness = await start({ scenario: { turns: [{ compaction: true, textDeltas: ["after compact"] }] } });
    const previous = inputMessage("previous-entry", "old history");
    const input = entry("current-entry", 2, "user", [{ type: "text", text: "current request" }]);
    const events: Array<Record<string, unknown>> = [];
    const result = await harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-auto-compact", [previous, input], "current-entry"),
    }), { onEvent: (event: Record<string, unknown>) => events.push(event) });

    expect(result.compactions).toHaveLength(1);
    expect(result.compactions[0]).toMatchObject({
      owner: "harness",
      provider: "windline-codex",
      coversThroughMessageId: "previous-entry",
      summary: null,
    });
    expect(events.some((event) => event.type === "compaction")).toBe(true);
  });

  it("interrupts an in-flight turn once and ignores the late completion", async () => {
    const harness = await start({ scenario: { turns: [{ hang: true }] } });
    const controller = new AbortController();
    const events: Array<Record<string, unknown>> = [];
    const pending = harness.call("run", runRequest(), {
      signal: controller.signal,
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });
    await waitFor(async () => (await harness.requests("turn/start")).length === 1);
    controller.abort();
    const result = await pending;

    expect(result.reason).toBe("cancelled");
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(events.find((event) => event.type === "finish")?.reason).toBe("cancelled");
    expect((await harness.requests("turn/interrupt")).length).toBe(1);
  });

  it("returns partial text, reasoning, and usage when a turn is cancelled", async () => {
    const harness = await start({ scenario: {
      turns: [{
        textDeltas: ["partial answer"],
        reasoningDeltas: ["partial reasoning"],
        usage: { inputTokens: 11, outputTokens: 4, reasoningOutputTokens: 2 },
        hangAfterDeltas: true,
      }],
    } });
    const controller = new AbortController();
    const events: Array<Record<string, unknown>> = [];
    const pending = harness.call("run", runRequest(), {
      signal: controller.signal,
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });
    await waitFor(async () => events.some((event) => event.type === "text_delta" && event.text === "partial answer"));
    controller.abort();
    const result = await pending;

    expect(result).toMatchObject({
      reason: "cancelled",
      text: "partial answer",
      reasoning: "partial reasoning",
      usage: { inputTokens: 11, outputTokens: 4, reasoningTokens: 2 },
    });
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(events.find((event) => event.type === "finish")?.reason).toBe("cancelled");
    expect((await harness.requests("turn/interrupt")).length).toBe(1);
  });

  it("settles cancellation during attachment reads once as cancelled", async () => {
    const harness = await start();
    const controller = new AbortController();
    let readStarted = false;
    let finishRead!: (value: { data: string; mimeType: string }) => void;
    const attachment = entry("attachment-input", 1, "user", [{
      type: "attachment_ref",
      attachmentId: "attachment-1",
      kind: "file",
      mimeType: "text/plain",
      name: "note.txt",
      sizeBytes: 8,
    }]);
    const events: Array<Record<string, unknown>> = [];
    const pending = harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-attachment-cancel", [attachment], attachment.id),
    }), {
      signal: controller.signal,
      attachments: {
        read(_attachmentId: string, signal: AbortSignal) {
          readStarted = true;
          expect(signal.aborted).toBe(false);
          return new Promise<{ data: string; mimeType: string }>((resolve) => { finishRead = resolve; });
        },
      },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    await waitFor(async () => readStarted);
    controller.abort();
    const outcome = await settleWithin(pending);
    expect(outcome.status).toBe("resolved");
    if (outcome.status !== "resolved") return;
    expect(outcome.value).toMatchObject({ reason: "cancelled" });
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(events.find((event) => event.type === "finish")?.reason).toBe("cancelled");
    expect(await harness.requests("turn/start")).toHaveLength(0);
    finishRead({ data: Buffer.from("late attachment").toString("base64"), mimeType: "text/plain" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
  });

  it("emits native tool events for Codex clock sleep items", async () => {
    const harness = await start({ scenario: { turns: [{ sleep: true }] } });
    const events: Array<Record<string, unknown>> = [];
    const result = await harness.call("run", runRequest(), {
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    expect(result.reason).toBe("stop");
    expect(events.filter((event) => event.type === "tool_call_start" || event.type === "tool_call_end")).toMatchObject([
      { type: "tool_call_start", callId: "sleep-fixture-turn-1", name: "clock/sleep", mediation: "native" },
      { type: "tool_call_end", callId: "sleep-fixture-turn-1", name: "clock/sleep", mediation: "native" },
    ]);
  });

  it("does not invoke dynamic tools for a request from another turn", async () => {
    const harness = await start({
      scenario: { turns: [{ toolCall: { callId: "wrong-turn-call", name: "lookup", turnId: "old-turn" } }] },
    });
    const specification = {
      name: "lookup",
      description: "Look up a fixture record",
      inputSchema: { type: "object", additionalProperties: false },
    };
    let calls = 0;
    const events: Array<Record<string, unknown>> = [];
    const input = inputMessage("wrong-turn-input", "call the tool");
    const result = await harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-wrong-turn-tool", [input], input.id, { tools: [specification] }),
    }), {
      tools: {
        list: () => [specification],
        async call() {
          calls += 1;
          return { content: [{ type: "text", text: "should not run" }] };
        },
      },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    expect(result.reason).toBe("stop");
    expect(calls).toBe(0);
    expect(events.some((event) => event.type === "tool_call_start")).toBe(false);
    const toolResult = (await harness.readLog()).find((item) =>
      item.direction === "server-result" && item.message.kind === "tool",
    );
    expect(toolResult?.message.result).toMatchObject({ success: false });
  });

  it.each([
    { namespace: "windline", name: "secret" },
    { namespace: "functions", name: "lookup" },
    { namespace: null, name: "lookup" },
  ])("rejects unadvertised dynamic tool %j", async (toolCall) => {
    const harness = await start({ scenario: { turns: [{ toolCall }] } });
    const specification = {
      name: "lookup",
      description: "Look up a fixture record",
      inputSchema: { type: "object", additionalProperties: false },
    };
    let calls = 0;
    const input = inputMessage("unadvertised-tool-input", "call the tool");
    const result = await harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-unadvertised-tool", [input], input.id, { tools: [specification] }),
    }), {
      tools: {
        list: () => [specification],
        async call() {
          calls += 1;
          return { content: [{ type: "text", text: "should not run" }] };
        },
      },
    });

    expect(result.reason).toBe("stop");
    expect(calls).toBe(0);
    const toolResult = (await harness.readLog()).find((item) =>
      item.direction === "server-result" && item.message.kind === "tool",
    );
    expect(toolResult?.message.result).toMatchObject({ success: false });
  });

  it("settles cancellation during an early model RPC promptly", async () => {
    const harness = await start({ scenario: { hangRequest: "model/list" } });
    const controller = new AbortController();
    const events: Array<Record<string, unknown>> = [];
    const pending = harness.call("run", runRequest(), {
      signal: controller.signal,
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });
    await waitFor(async () => (await harness.requests("model/list")).length === 1);
    controller.abort();
    const outcome = await settleWithin(pending);

    expect(outcome.status).toBe("resolved");
    if (outcome.status !== "resolved") return;
    expect(outcome.value).toMatchObject({ reason: "cancelled" });
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(events.find((event) => event.type === "finish")?.reason).toBe("cancelled");
    expect(await harness.requests("thread/start")).toHaveLength(0);
  });

  it("does not emit late tool completions or stale turn deltas after finish", async () => {
    const harness = await start({
      scenario: { turns: [{ toolCall: { callId: "late-tool-call", name: "lookup" }, textDeltas: ["stale after finish"] }] },
    });
    const specification = {
      name: "lookup",
      description: "Look up a fixture record",
      inputSchema: { type: "object", additionalProperties: false },
    };
    let resolveTool!: (value: { content: Array<{ type: "text"; text: string }> }) => void;
    let toolStarted = false;
    const delayedTool = new Promise<{ content: Array<{ type: "text"; text: string }> }>((resolve) => { resolveTool = resolve; });
    const controller = new AbortController();
    const events: Array<Record<string, unknown>> = [];
    const input = inputMessage("late-tool-input", "call the tool");
    const pending = harness.call("run", runRequest({
      messages: undefined,
      handoff: handoff("session-late-tool", [input], input.id, { tools: [specification] }),
    }), {
      signal: controller.signal,
      tools: {
        list: () => [specification],
        call() {
          toolStarted = true;
          return delayedTool;
        },
      },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    await waitFor(async () => toolStarted);
    controller.abort();
    const outcome = await settleWithin(pending);
    expect(outcome.status).toBe("resolved");
    if (outcome.status !== "resolved") return;
    expect(outcome.value.reason).toBe("cancelled");
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    const finishIndex = events.findIndex((event) => event.type === "finish");

    resolveTool({ content: [{ type: "text", text: "late tool result" }] });
    await waitFor(async () => (await harness.readLog()).some((item) =>
      item.direction === "server" && item.message.method === "item/agentMessage/delta" &&
      (item.message.params as Record<string, unknown>)?.delta === "stale after finish",
    ));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events.slice(finishIndex + 1)).toEqual([]);
  });

  it("omits structured output from failures when JSON is malformed or violates the schema", async () => {
    const harness = await start({
      scenario: { turns: [{ textDeltas: ['{"answer":7}'] }, { textDeltas: ["not-json"] }] },
    });
    const outputSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };

    for (const runId of ["invalid-schema-output", "malformed-json-output"]) {
      const events: Array<Record<string, unknown>> = [];
      const result = await harness.call("run", runRequest({ runId, outputSchema }), {
        onEvent: (event: Record<string, unknown>) => events.push(event),
      });
      expect(result.reason).toBe("error");
      expect(result).not.toHaveProperty("structuredOutput");
      const finish = events.find((event) => event.type === "finish");
      expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
      expect(finish?.reason).toBe("error");
      expect(finish).not.toHaveProperty("structuredOutput");
    }
  });

  it("drops native session reuse when a completed handoff turn fails output schema validation", async () => {
    const harness = await start({ scenario: { turns: [{ textDeltas: ['{"answer":7}'] }, {}] } });
    const sessionId = "session-invalid-schema-cache";
    const first = inputMessage("invalid-schema-cache-first", "return an answer");
    const outputSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const invalid = await harness.call("run", runRequest({
      runId: "invalid-schema-cache-run",
      messages: undefined,
      handoff: handoff(sessionId, [first], first.id),
      outputSchema,
    }));
    expect(invalid.reason).toBe("error");

    const next = entry("invalid-schema-cache-next", 2, "user", [{ type: "text", text: "continue" }]);
    const resumed = await harness.call("run", runRequest({
      runId: "invalid-schema-cache-next-run",
      messages: undefined,
      handoff: handoff(sessionId, [first, next], next.id),
    }));
    expect(resumed.reason).toBe("stop");
    expect(await harness.requests("thread/start")).toHaveLength(2);
    expect(await harness.requests("thread/resume")).toHaveLength(0);
  });

  it("ignores requested effort when the model exposes no effort control", async () => {
    const harness = await start({
      scenario: {
        models: [{
          id: "gpt-no-effort",
          isDefault: true,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: null,
        }],
      },
    });
    const events: Array<Record<string, unknown>> = [];
    const result = await harness.call("run", runRequest({ model: "gpt-no-effort", effort: "xhigh" }), {
      onEvent: (event: Record<string, unknown>) => events.push(event),
    });

    expect(result.reason).toBe("stop");
    expect(result).not.toHaveProperty("effortUsed");
    expect((await harness.requests("turn/start"))[0]?.params).not.toHaveProperty("effort");
    const finish = events.find((event) => event.type === "finish");
    expect(finish).not.toHaveProperty("effortUsed");
  });

  it("maps failed turns to the matching structured error", async () => {
    const failedTurn = await start({
      scenario: {
        turns: [{
          status: "failed",
          error: {
            message: "context window reached",
            codexErrorInfo: "contextWindowExceeded",
            additionalDetails: null,
            misalignment: null,
          },
        }],
      },
    });
    const contextError = await failedTurn.call("run", runRequest());
    expect(contextError).toMatchObject({ reason: "error", error: { code: "context_overflow", retryable: false } });
  });

  it("settles a child process crash as provider unavailable", async () => {
    const crashed = await start({ scenario: { turns: [{ crash: true }] } });
    const processError = await crashed.call("run", runRequest());
    expect(processError).toMatchObject({ reason: "error", error: { code: "provider_unavailable", retryable: true } });
  });

  it("fails closed when the isolated Codex home is unauthenticated", async () => {
    const unauthenticated = await start({
      scenario: { account: { account: null, userId: null, requiresOpenaiAuth: true } },
    });
    const authError = await unauthenticated.call("run", runRequest());
    expect(authError).toMatchObject({ reason: "error", error: { code: "auth", retryable: false } });
  });

  it("retries API key login after a non-crash rejection in the same app-server process", async () => {
    const harness = await start({
      scenario: { failRequest: { method: "account/login/start" }, requireLogin: true },
      pluginConfig: { apiKey: "fixture-only-api-key" },
    });

    const failed = await harness.call("run", runRequest({ runId: "login-rejected-first" }));
    const retried = await harness.call("run", runRequest({ runId: "login-rejected-retry" }));

    expect(failed).toMatchObject({ reason: "error", error: { code: "auth" } });
    expect(retried.reason).toBe("stop");
    expect(await harness.requests("account/login/start")).toHaveLength(2);
    expect((await harness.readLog()).filter((item) => item.direction === "meta")).toHaveLength(1);
  });

  it("retries API key login after a request timeout in the same app-server process", async () => {
    const harness = await start({
      scenario: { hangRequestOnce: "account/login/start", requireLogin: true },
      pluginConfig: { apiKey: "fixture-only-api-key", interactionTimeoutMs: 300 },
    });

    const failed = await harness.call("run", runRequest({ runId: "login-timeout-first" }));
    const retried = await harness.call("run", runRequest({ runId: "login-timeout-retry" }));

    expect(failed).toMatchObject({ reason: "error", error: { code: "provider_unavailable", retryable: true } });
    expect(retried.reason).toBe("stop");
    expect(await harness.requests("account/login/start")).toHaveLength(2);
    expect((await harness.readLog()).filter((item) => item.direction === "meta")).toHaveLength(1);
  });
});
