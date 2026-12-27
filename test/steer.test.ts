import { afterEach, expect, it, setDefaultTimeout } from "bun:test";
import type { InferenceStreamEvent } from "@windline/sdk";
import { createHarness, entry, handoff, waitFor, type TestHarness } from "./fixtures/harness.js";

type SteerHandler = (text: string) => Promise<void>;

const active: TestHarness[] = [];
const sessionId = "session-steering";
const model = "gpt-5.2";
const provider = "windline-codex";

setDefaultTimeout(15_000);

afterEach(async () => {
  for (const harness of active.splice(0)) await harness.dispose();
});

async function start(scenario: Record<string, unknown>) {
  const harness = await createHarness({ scenario });
  active.push(harness);
  harness.enableTestPermissions();
  return harness;
}

function message(id: string, seq: number, text: string) {
  return entry(id, seq, "user", [{ type: "text", text }]);
}

function runRequest(runId: string, entries: Array<ReturnType<typeof entry>>) {
  return { runId, model, handoff: handoff(sessionId, entries, entries.at(-1)!.id) };
}

function steering() {
  const registrations: Array<SteerHandler | undefined> = [];
  return {
    registrations,
    registerSteer(handler: SteerHandler | undefined) { registrations.push(handler); },
    async waitForHandler() {
      await waitFor(async () => typeof registrations.at(-1) === "function", 5_000);
      return registrations.at(-1)!;
    },
  };
}

it("steers the confirmed active turn and rebuilds from canonical history once", async () => {
  const harness = await start({ turns: [
    { finishOnSteer: true, startResponseDelayMs: 25, completeBeforeSteerReply: true },
    {},
    {},
  ] });
  const { registerSteer, registrations, waitForHandler } = steering();
  let registrationsAtEarlyProgress: number | undefined;
  const first = message("first", 1, "initial question");
  const firstRun = harness.call("run", runRequest("first-run", [first]), {
    registerSteer,
    onEvent(event: InferenceStreamEvent) {
      if (event.type === "reasoning_delta") registrationsAtEarlyProgress = registrations.length;
    },
  });
  const steer = await waitForHandler();
  expect(registrationsAtEarlyProgress).toBe(0);
  await expect(steer(" \n")).rejects.toThrow("non-blank text");
  await expect(steer(undefined as unknown as string)).rejects.toThrow("non-blank text");
  expect(await harness.requests("turn/steer")).toHaveLength(0);

  const text = "  use the blue example  \n";
  await steer(text);
  expect(registrations).toEqual([steer, undefined]);
  const firstResult = await firstRun;
  expect(firstResult).toMatchObject({ reason: "stop", text: `fixture steered response: ${text}` });
  const steerRequests = await harness.requests("turn/steer");
  expect(steerRequests).toHaveLength(1);
  expect(steerRequests[0]?.params).toEqual({
    threadId: "fixture-thread-1",
    expectedTurnId: "fixture-turn-1",
    input: [{ type: "text", text, text_elements: [] }],
  });
  expect(await harness.requests("turn/start")).toHaveLength(1);

  const persistedSteer = message("steer", 2, text);
  const answer = entry("answer", 3, "assistant", [{ type: "text", text: firstResult.text }], {
    origin: { provider, model, runId: "first-run" },
  });
  const second = message("second", 4, "follow-up question");
  const history = [first, persistedSteer, answer, second];
  expect(await harness.call("run", runRequest("second-run", history))).toMatchObject({ reason: "stop" });
  expect(await harness.requests("thread/start")).toHaveLength(2);
  expect(await harness.requests("thread/resume")).toHaveLength(0);
  const injections = await harness.requests("thread/inject_items");
  expect(injections).toHaveLength(1);
  expect(injections[0]?.params).toMatchObject({ threadId: "fixture-thread-2" });
  const imported = JSON.stringify(injections[0]?.params);
  expect(imported.split("[History; user; entry=steer;")).toHaveLength(2);
  expect(imported).toContain("use the blue example");
  const starts = await harness.requests("turn/start");
  expect(starts[1]?.params).toMatchObject({ threadId: "fixture-thread-2", input: [{ type: "text", text: "follow-up question" }] });

  const third = message("third", 5, "last question");
  expect(await harness.call("run", runRequest("third-run", [...history, third]))).toMatchObject({ reason: "stop" });
  expect(await harness.requests("thread/resume")).toMatchObject([{ params: { threadId: "fixture-thread-2" } }]);
  expect(await harness.requests("thread/inject_items")).toHaveLength(1);
});

it("keeps a rejected steer out of history and rejects a stale handler on the same native thread", async () => {
  const harness = await start({ turns: [
    { finishOnSteer: true, steerError: { code: -32600, message: "fixture rejected private text" } },
    { finishOnSteer: true },
  ] });
  const first = message("first", 1, "initial question");
  const firstSteering = steering();
  const firstRun = harness.call("run", runRequest("first-run", [first]), firstSteering);
  const oldSteer = await firstSteering.waitForHandler();
  await expect(oldSteer("private text")).rejects.toThrow("Codex app-server request failed");
  expect(await firstRun).toMatchObject({ reason: "stop", text: "fixture original response" });
  expect(firstSteering.registrations).toEqual([oldSteer, undefined]);

  const second = message("second", 2, "follow-up question");
  const secondSteering = steering();
  const secondRun = harness.call("run", runRequest("second-run", [first, second]), secondSteering);
  const newSteer = await secondSteering.waitForHandler();
  await expect(oldSteer("stale message")).rejects.toThrow("no longer available for steering");
  expect(await harness.requests("turn/steer")).toHaveLength(1);
  await newSteer("current message");
  expect(await secondRun).toMatchObject({ reason: "stop", text: "fixture steered response: current message" });
  expect(await harness.requests("thread/start")).toHaveLength(1);
  expect(await harness.requests("thread/resume")).toMatchObject([{ params: { threadId: "fixture-thread-1" } }]);
  expect(await harness.requests("thread/inject_items")).toHaveLength(0);
  expect(await harness.requests("turn/steer")).toMatchObject([
    { params: { expectedTurnId: "fixture-turn-1" } },
    { params: { expectedTurnId: "fixture-turn-2" } },
  ]);
});

it("rejects an acknowledgement for the wrong turn and rebuilds without the rejected input", async () => {
  const harness = await start({ turns: [{ finishOnSteer: true, steerReplyTurnId: "wrong-turn" }, {}] });
  const first = message("first", 1, "initial question");
  const firstSteering = steering();
  const firstRun = harness.call("run", runRequest("first-run", [first]), firstSteering);
  const steer = await firstSteering.waitForHandler();
  await expect(steer("uncertain input")).rejects.toThrow("did not acknowledge steering for the expected turn");
  expect(await firstRun).toMatchObject({ reason: "stop" });

  const second = message("second", 2, "follow-up question");
  expect(await harness.call("run", runRequest("second-run", [first, second]))).toMatchObject({ reason: "stop" });
  expect(await harness.requests("thread/start")).toHaveLength(2);
  expect(await harness.requests("thread/resume")).toHaveLength(0);
  const injections = await harness.requests("thread/inject_items");
  expect(injections).toHaveLength(1);
  expect(JSON.stringify(injections)).not.toContain("uncertain input");
});

it("unregisters on abort and rejects a steer with a pending RPC", async () => {
  const harness = await start({ turns: [{ hang: true }], hangRequest: "turn/steer" });
  const first = message("first", 1, "initial question");
  const { registerSteer, registrations, waitForHandler } = steering();
  const controller = new AbortController();
  const run = harness.call("run", runRequest("first-run", [first]), { registerSteer, signal: controller.signal });
  const steer = await waitForHandler();
  const outcome = steer("before abort").then(() => undefined, (error: unknown) => error);
  await waitFor(async () => (await harness.requests("turn/steer")).length === 1);
  controller.abort();
  expect(registrations).toEqual([steer, undefined]);
  const error = await outcome;
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("cancelled");
  await expect(steer("after abort")).rejects.toThrow("cancelled");
  expect(await run).toMatchObject({ reason: "cancelled" });
  expect(await harness.requests("turn/steer")).toHaveLength(1);
  expect(await harness.requests("turn/interrupt")).toMatchObject([
    { params: { threadId: "fixture-thread-1", turnId: "fixture-turn-1" } },
  ]);
});

it("only registers steering for handoff turns", async () => {
  const harness = await start({});
  const registration = steering();
  const result = await harness.call("run", { model, messages: [message("first", 1, "one shot")] }, registration);
  expect(result).toMatchObject({ reason: "stop" });
  expect(registration.registrations).toEqual([]);
});
