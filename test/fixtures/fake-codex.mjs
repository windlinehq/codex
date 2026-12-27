#!/usr/bin/env node
// A deterministic Codex app-server peer. It speaks the newline-delimited JSON
// protocol on stdio and records both directions for black-box assertions.
import { appendFileSync, readFileSync } from "node:fs";

const scenario = JSON.parse(readFileSync(process.env.WINDLINE_CODEX_SCENARIO, "utf8"));
const logPath = process.env.WINDLINE_CODEX_LOG;
let buffer = "";
let turnIndex = 0;
let serverRequestId = 1;
let threadIndex = 0;
let compactIndex = 0;
let loginSuccessful = false;
let hangRequestOnceUsed = false;
const activeTurns = new Map();
const pendingServerRequests = new Map();

function record(direction, message) {
  appendFileSync(logPath, `${JSON.stringify({ direction, message })}\n`);
}

function safeClientMessage(message) {
  if (message.method !== "account/login/start") return message;
  return {
    ...message,
    params: {
      type: message.params?.type,
      ...(typeof message.params?.apiKey === "string" ? { apiKeyPresent: true } : {}),
    },
  };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
  record("server", message);
}

function respond(id, result) {
  send({ id, result });
}

function respondError(id, error) {
  send({ id, error });
}

function notification(method, params) {
  send({ method, params });
}

function request(method, params) {
  const id = `fake-${serverRequestId++}`;
  const promise = new Promise((resolve) => pendingServerRequests.set(String(id), resolve));
  send({ id, method, params });
  return promise;
}

function model(id, overrides = {}) {
  return {
    id,
    model: id,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName: `Fixture ${id}`,
    description: "Deterministic local model fixture",
    modelSpecialty: null,
    hidden: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map((reasoningEffort) => ({
      reasoningEffort,
      description: `Fixture ${reasoningEffort} effort`,
    })),
    defaultReasoningEffort: "medium",
    inputModalities: ["text", "image"],
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    serviceTiers: [{ id: "fast", name: "Fast", description: "Fixture fast tier" }],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: false,
    ...overrides,
  };
}

function thread(id, modelId = "gpt-5.2") {
  return {
    id,
    sessionId: `session-${id}`,
    forkedFromId: null,
    attachedToThreadId: null,
    parentThreadId: null,
    preview: "fixture thread",
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: "normal",
    modelProvider: "openai",
    model: modelId,
    reasoningEffort: "medium",
    createdAt: 0,
    updatedAt: 0,
    status: { type: "idle" },
    path: null,
    turns: [],
  };
}

function completedTurn(threadId, turnId, status = "completed", error = null) {
  return {
    id: turnId,
    clientTurnId: null,
    rootTurnId: null,
    items: [],
    itemsView: "full",
    status,
    error,
    startedAt: 0,
    completedAt: 0,
    durationMs: 1,
  };
}

function configuredFailure(method) {
  const failure = scenario.failRequest;
  if (!failure || failure.method !== method || failure.used) return undefined;
  failure.used = true;
  return failure.error ?? { code: -32001, message: `fixture rejected ${method}` };
}

async function emitTurn(threadId, turnId, turnScenario) {
  notification("turn/started", {
    threadId,
    turn: { id: turnId, status: "inProgress", items: [] },
  });

  if (turnScenario.approval) {
    if (turnScenario.approval.item) {
      notification("item/started", { threadId, turnId, item: turnScenario.approval.item });
    }
    const result = await request(turnScenario.approval.method ?? "item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "approval-item",
      kind: "command",
      command: ["sh", "-c", "printf unsafe"],
      cwd: "/tmp",
      reason: "fixture approval probe",
      ...(turnScenario.approval.params ?? {}),
    });
    record("server-result", { kind: "approval", result });
  }

  if (turnScenario.toolCall) {
    const toolCall = turnScenario.toolCall;
    const result = await request("item/tool/call", {
      threadId,
      turnId: toolCall.turnId ?? turnId,
      callId: toolCall.callId ?? `tool-call-${turnId}`,
      namespace: "namespace" in toolCall ? toolCall.namespace : "windline",
      tool: toolCall.name,
      arguments: toolCall.input ?? {},
      ...(toolCall.supportedResultFormat ? { supportedResultFormat: toolCall.supportedResultFormat } : {}),
    });
    record("server-result", { kind: "tool", result });
  }

  if (turnScenario.sleep) {
    const item = { type: "sleep", id: `sleep-${turnId}`, durationMs: turnScenario.sleepDurationMs ?? 1_000 };
    notification("item/started", { threadId, turnId, item, startedAtMs: 1 });
    notification("item/completed", { threadId, turnId, item: { ...item, startedAtMs: 1, completedAtMs: 2 }, completedAtMs: 2 });
  }

  for (const [index, delta] of (turnScenario.reasoningDeltas ?? []).entries()) {
    notification("item/reasoning/summaryTextDelta", {
      threadId,
      turnId,
      itemId: `reasoning-${turnId}`,
      delta,
      summaryIndex: index,
    });
  }

  for (const delta of turnScenario.textDeltas ?? ["fixture response"]) {
    notification("item/agentMessage/delta", {
      threadId,
      turnId,
      itemId: `message-${turnId}`,
      delta,
    });
  }

  if (turnScenario.compaction) {
    const item = { type: "contextCompaction", id: `compaction-${turnId}` };
    notification("item/started", { threadId, turnId, item, startedAtMs: 1 });
    notification("item/completed", { threadId, turnId, item: { ...item, startedAtMs: 1, completedAtMs: 2 }, completedAtMs: 2 });
  }

  if (turnScenario.usage) {
    notification("thread/tokenUsage/updated", {
      threadId,
      turnId,
      tokenUsage: {
        total: {
          inputTokens: turnScenario.usage.inputTokens,
          outputTokens: turnScenario.usage.outputTokens,
          reasoningOutputTokens: turnScenario.usage.reasoningOutputTokens ?? 0,
          cachedInputTokens: turnScenario.usage.cachedInputTokens ?? 0,
          cacheWriteInputTokens: turnScenario.usage.cacheWriteInputTokens ?? 0,
        },
        last: { totalTokens: turnScenario.usage.inputTokens + turnScenario.usage.outputTokens },
        modelContextWindow: 128000,
      },
    });
  }

  if (turnScenario.hangAfterDeltas) return;

  const status = turnScenario.status ?? "completed";
  notification("turn/completed", {
    threadId,
    turn: completedTurn(threadId, turnId, status, turnScenario.error ?? null),
  });
  activeTurns.delete(threadId);
}

async function handle(message) {
  record("client", safeClientMessage(message));
  if (message.method === "initialized") return;

  if (message.method === undefined && message.id !== undefined) {
    const resolve = pendingServerRequests.get(String(message.id));
    if (resolve) {
      pendingServerRequests.delete(String(message.id));
      resolve(message.result ?? message.error);
    }
    return;
  }

  const { id, method, params = {} } = message;
  if (scenario.hangRequestOnce === method && !hangRequestOnceUsed) {
    hangRequestOnceUsed = true;
    return;
  }
  const failure = configuredFailure(method);
  if (failure) {
    respondError(id, failure);
    return;
  }
  if (scenario.hangRequest === method) return;

  switch (method) {
    case "initialize":
      respond(id, {
        userAgent: "codex-fixture/1.0.0",
        codexHome: process.env.CODEX_HOME,
        platformFamily: "unix",
        platformOs: "linux",
      });
      return;
    case "account/read":
      respond(id, scenario.requireLogin && !loginSuccessful
        ? { account: null, userId: null, requiresOpenaiAuth: true }
        : scenario.account ?? {
            account: { type: "apiKey" },
            userId: "fixture-account",
            requiresOpenaiAuth: false,
          });
      return;
    case "account/login/start":
      if (params.type === "apiKey") {
        loginSuccessful = true;
        respond(id, { type: "apiKey" });
        return;
      }
      {
        const login = scenario.login ?? {};
        const loginId = login.loginId ?? "fixture-login-id";
        loginSuccessful = login.success !== false;
        const defaults = params.type === "chatgptDeviceCode"
          ? { loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH" }
          : { loginId, authUrl: "https://auth.openai.com/codex/login" };
        respond(id, { ...defaults, ...(login.startResult ?? {}) });
        if (login.completion !== "pending") {
          setTimeout(() => notification("account/login/completed", {
            loginId,
            success: login.success !== false,
            ...(typeof login.error === "string" ? { error: login.error } : {}),
          }), login.delayMs ?? 0);
        }
      }
      return;
    case "account/login/cancel":
      respond(id, {});
      return;
    case "account/logout":
      loginSuccessful = false;
      respond(id, {});
      return;
    case "model/list": {
      const pages = scenario.modelPages ?? (Array.isArray(scenario.models)
        ? [{ data: scenario.models.map(({ id, ...overrides }) => model(id, overrides)), nextCursor: null }]
        : [
          { data: [model("gpt-5.2", { isDefault: true })], nextCursor: "page-2" },
          { data: [model("gpt-5.1")], nextCursor: null },
        ]);
      const pageIndex = params.cursor ? Number(String(params.cursor).replace("page-", "")) - 1 : 0;
      respond(id, pages[pageIndex] ?? { data: [], nextCursor: null });
      return;
    }
    case "thread/start": {
      const threadId = scenario.threadId ?? `fixture-thread-${++threadIndex}`;
      respond(id, {
        thread: thread(threadId, params.model ?? "gpt-5.2"),
        model: params.model ?? "gpt-5.2",
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: params.cwd ?? process.cwd(),
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy: params.approvalPolicy ?? "untrusted",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly" },
        activePermissionProfile: null,
      });
      return;
    }
    case "thread/resume": {
      const threadId = params.threadId;
      respond(id, {
        thread: thread(threadId, params.model ?? "gpt-5.2"),
        model: params.model ?? "gpt-5.2",
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: params.cwd ?? process.cwd(),
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy: params.approvalPolicy ?? "untrusted",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly" },
        activePermissionProfile: null,
      });
      return;
    }
    case "thread/inject_items":
      respond(id, {});
      return;
    case "thread/compact/start": {
      const threadId = params.threadId;
      const turnId = `compact-${serverRequestId++}`;
      const compactScenarios = scenario.compactScenarios;
      const compactScenario = Array.isArray(compactScenarios)
        ? compactScenarios[compactIndex] ?? {}
        : scenario.compact ?? {};
      compactIndex += 1;
      record("server-result", { kind: "compact-start", threadId, turnId, result: {} });
      activeTurns.set(threadId, { turnId, selected: compactScenario });
      if (compactScenario.errorBeforeTurnStarted) {
        notification("error", {
          threadId,
          turnId,
          error: compactScenario.turnError ?? { message: "fixture compaction admission error", codexErrorInfo: "invalidRequest" },
          willRetry: false,
        });
        activeTurns.delete(threadId);
        setTimeout(() => respond(id, {}), compactScenario.startResponseDelayMs ?? 100);
        return;
      }
      respond(id, {});
      if (compactScenario.staleErrorBeforeTurnStarted) {
        notification("error", {
          threadId,
          turnId: compactScenario.staleTurnId ?? "fixture-turn-1",
          error: { message: "stale fixture turn error", codexErrorInfo: "invalidRequest" },
          willRetry: false,
        });
      }
      notification("turn/started", {
        threadId,
        turn: { id: turnId, status: "inProgress", items: [] },
      });
      if (compactScenario.errorNotification) {
        notification("error", {
          threadId,
          turnId,
          error: compactScenario.turnError ?? { message: "fixture compaction error", codexErrorInfo: "invalidRequest" },
          willRetry: compactScenario.willRetry === true,
        });
      }
      if (compactScenario.hangAfterError) return;
      if (compactScenario.hang) return;
      if (compactScenario.contextCompaction !== false) {
        const item = { type: "contextCompaction", id: `item-${turnId}` };
        notification("item/started", { threadId, turnId, item, startedAtMs: 1 });
        notification("item/completed", { threadId, turnId, item: { ...item, startedAtMs: 1, completedAtMs: 2 }, completedAtMs: 2 });
      }
      notification("turn/completed", {
        threadId,
        turn: completedTurn(threadId, turnId, compactScenario.status ?? "completed", compactScenario.error ?? null),
      });
      activeTurns.delete(threadId);
      return;
    }
    case "turn/start": {
      const turnId = `fixture-turn-${++turnIndex}`;
      const selected = (scenario.turns ?? [])[turnIndex - 1] ?? {};
      activeTurns.set(params.threadId, { turnId, selected });
      const reply = () => respond(id, {
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], status: "inProgress", error: null },
      });
      if (selected.finishOnSteer) {
        notification("turn/started", { threadId: params.threadId, turn: { id: turnId, status: "inProgress", items: [] } });
        if (selected.startResponseDelayMs) {
          notification("item/reasoning/summaryTextDelta", {
            threadId: params.threadId, turnId, itemId: `reasoning-${turnId}`, delta: "fixture early progress",
          });
          setTimeout(reply, selected.startResponseDelayMs);
        } else reply();
        return;
      }
      reply();
      if (selected.crash) {
        setTimeout(() => process.exit(17), 5);
        return;
      }
      if (!selected.hang) setTimeout(() => void emitTurn(params.threadId, turnId, selected), 5);
      return;
    }
    case "turn/steer": {
      const { threadId, expectedTurnId, input } = params;
      const active = activeTurns.get(threadId);
      const text = input?.[0]?.text;
      if (!active || active.turnId !== expectedTurnId || input?.length !== 1 || input[0].type !== "text" ||
          typeof text !== "string" || !text.trim()) {
        respondError(id, { code: -32600, message: "fixture rejected stale or invalid steering input" });
        return;
      }
      const { turnId, selected } = active;
      const reply = () => selected.steerError
        ? respondError(id, selected.steerError)
        : respond(id, { turnId: selected.steerReplyTurnId ?? turnId });
      if (!selected.completeBeforeSteerReply) reply();
      if (selected.finishOnSteer) {
        notification("item/agentMessage/delta", {
          threadId, turnId, itemId: `message-${turnId}`,
          delta: selected.steerError ? "fixture original response" : `fixture steered response: ${text}`,
        });
        notification("turn/completed", { threadId, turn: completedTurn(threadId, turnId) });
        activeTurns.delete(threadId);
      }
      if (selected.completeBeforeSteerReply) setTimeout(reply, 25);
      return;
    }
    case "turn/interrupt": {
      const active = activeTurns.get(params.threadId);
      respond(id, {});
      if (active) {
        activeTurns.delete(params.threadId);
        notification("turn/completed", {
          threadId: params.threadId,
          turn: completedTurn(params.threadId, active.turnId, "interrupted"),
        });
      }
      return;
    }
    default:
      respondError(id, { code: -32601, message: `Method not found: ${method}` });
  }
}

record("meta", {
  type: "start",
  args: process.argv.slice(2),
  codexHome: process.env.CODEX_HOME ?? null,
  cwd: process.cwd(),
});

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    void handle(message);
  }
});
