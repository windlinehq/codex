import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, type TestHarness } from "./fixtures/harness.js";

const active: TestHarness[] = [];

afterEach(async () => {
  for (const harness of active.splice(0)) await harness.dispose();
});

describe("one-shot Codex runs", () => {
  it("registers and bridges Windline tools on an ephemeral thread", async () => {
    const harness = await createHarness({
      scenario: {
        turns: [{
          toolCall: { callId: "one-shot-call", name: "lookup", input: { query: "windline" } },
          textDeltas: ["done"],
        }],
      },
    });
    active.push(harness);
    harness.enableTestPermissions();
    const specification = {
      name: "lookup",
      description: "Look up a fixture record",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    };
    const calls: unknown[] = [];

    const result = await harness.call("run", {
      runId: "one-shot-run",
      model: "gpt-5.2",
      systemPrompt: "Use the fixture.",
      messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "Look up windline." }] }],
    }, {
      tools: {
        list: () => [specification],
        async call(callId: string, name: string, input: unknown) {
          calls.push({ callId, name, input });
          return { content: [{ type: "text", text: "fixture result" }] };
        },
      },
    });

    expect(result).toMatchObject({ reason: "stop", text: "done" });
    expect(calls).toEqual([{ callId: "one-shot-call", name: "lookup", input: { query: "windline" } }]);
    const start = (await harness.requests("thread/start"))[0];
    expect(start?.params).toMatchObject({
      ephemeral: true,
      baseInstructions: "Use the fixture.",
      sandbox: "read-only",
      config: { developer_instructions: expect.stringContaining("Windline tools have their own permissions") },
      dynamicTools: [{
        type: "namespace", name: "windline",
        tools: [{ type: "function", name: "lookup", description: specification.description }],
      }],
    });
    expect(start?.params).not.toHaveProperty("config.include_permissions_instructions");
  });
});
