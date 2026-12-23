import { afterEach, beforeEach, expect, it, jest } from "bun:test";
import { WindlineCodex } from "../src/codex.js";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function start() {
  const plugin = new WindlineCodex();
  const state = plugin["newTurnState"]("thread", "run", {} as never, { onEvent() {} } as never, undefined);
  const done = plugin["awaitTurn"](state);
  const emit = (method: string, params: Record<string, unknown>) =>
    plugin["onTurnMessage"](state, { method }, params);
  return { state, done, emit };
}

it("continues past an hour with regular progress, then expires after ten quiet minutes", async () => {
  const { state, done, emit } = start();
  for (const method of ["item/agentMessage/delta", "item/reasoning/textDelta", "item/started",
    "item/commandExecution/outputDelta", "item/completed", "item/mcpToolCall/progress", "item/agentMessage/delta"]) {
    jest.advanceTimersByTime(540_000);
    expect(state.terminal).toBeUndefined();
    emit(method, { delta: "running", message: "progress", item: { type: "reasoning", id: "item" } });
  }
  jest.advanceTimersByTime(599_999);
  expect(state.terminal).toBeUndefined();
  emit("item/agentMessage/delta", { delta: "" });
  emit("error", { willRetry: true });
  jest.advanceTimersByTime(1);
  expect(state.terminal).toBe("failed");
  expect(String(state.error)).toContain("inactivity");
  await done;
  expect(state.noteActivity).toBeUndefined();
});

it("isolates concurrent turn timers and clears the timer on completion", async () => {
  const a = start(), b = start();
  jest.advanceTimersByTime(300_000);
  a.emit("item/agentMessage/delta", { delta: "ok" });
  jest.advanceTimersByTime(300_000);
  expect(b.state.terminal).toBe("failed");
  expect(a.state.terminal).toBeUndefined();
  a.state.complete({ status: "completed" });
  await Promise.all([a.done, b.done]);
  expect(a.state.noteActivity).toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
});

it("renews the deadline at both ends of a Windline tool call", async () => {
  const plugin = new WindlineCodex();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const opts = { onEvent() {}, tools: { async call() { await pending; return { content: [] }; } } };
  const state = plugin["newTurnState"]("thread", "run", {} as never, opts as never, undefined);
  state.turnId = "turn";
  state.allowedTools.add("lookup");
  plugin["activeTurns"].set("thread", state);
  const done = plugin["awaitTurn"](state);
  jest.advanceTimersByTime(540_000);
  const result = plugin["handleDynamicTool"]({
    namespace: "windline", threadId: "thread", turnId: "turn", callId: "1", tool: "lookup",
  });
  jest.advanceTimersByTime(540_000);
  expect(state.terminal).toBeUndefined();
  finish();
  await result;
  jest.advanceTimersByTime(540_000);
  expect(state.terminal).toBeUndefined();
  state.cancel();
  await done;
  expect(jest.getTimerCount()).toBe(0);
});
