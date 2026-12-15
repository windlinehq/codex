import { afterEach, describe, expect, it } from "bun:test";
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

describe("windline-codex app-server integration", () => {
  it("registers through Core, initializes the isolated CLI, and pages the model catalog", async () => {
    const harness = await start({ withAgent: true });

    expect(harness.core.providers("inference@1")).toContain("windline-codex");
    expect(harness.core.plugins.map((plugin) => plugin.manifest.name)).toContain("windline-codex");

    const capabilities = await harness.call("getCapabilities");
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
    expect(capabilities.unmediatedNativeTools).toEqual([
      expect.objectContaining({ name: "apply_patch", canDisable: false, enabledByDefault: true }),
    ]);
    expect(models.map((model: { id: string }) => model.id)).toEqual(["gpt-5.2", "gpt-5.1"]);
    expect(models[0]).toMatchObject({
      provider: "windline-codex",
      id: "gpt-5.2",
      supportsTools: true,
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
    });
    expect(events.filter((event) => event.type === "text_delta").map((event) => event.text).join("")).toBe("safe answer");
    expect(events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("")).toBe("checking the fixture");
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(toolCalls).toEqual([{ callId: "call-42", name: "lookup", input: { query: "windline" }, aborted: false }]);

    const requests = await harness.requests();
    const threadStart = requests.find((message) => message.method === "thread/start");
    expect(threadStart?.params).toMatchObject({
      dynamicTools: [{
        type: "function",
        name: "lookup",
        description: "Look up a fixture record",
        inputSchema: specification.inputSchema,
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

  it("uses read-only sandbox defaults for opted-in native tools on start, resume, and turn", async () => {
    const harness = await start({ pluginConfig: { allowNativeTools: true } });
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
    expect(threadStart?.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
    expect(threadResume?.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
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
      handoff: handoff("session-cache", [first], "user-1"),
    }));
    await harness.call("run", runRequest({
      runId: "run-user-2",
      messages: undefined,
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
    expect(requests.filter((message) => message.method === "thread/start")).toHaveLength(1);

    const unavailable = await harness.call("compact", {
      handoff: handoff("unknown-session", [first], "before-compact"),
      model: "gpt-5.2",
      trigger: "manual",
      instructions: "write a custom summary",
    });
    expect(unavailable).toEqual({ status: "unavailable" });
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
});
