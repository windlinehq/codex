import { expect, it } from "bun:test";
import { createHarness } from "./fixtures/harness.js";

it("fails closed on model discovery and inference without explicit grants", async () => {
  const logs: string[] = [];
  const harness = await createHarness({ log: (line) => logs.push(line) });
  try {
    await expect(harness.call("listModels")).rejects.toThrow("Permission denied: inference.models.read.");
    await expect(harness.call("getCapabilities")).rejects.toThrow("Permission denied: inference.models.read.");

    const result = await harness.call("run", {
      runId: "unauthorized-run",
      model: "gpt-5.2",
      messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    });
    expect(result).toMatchObject({
      reason: "error",
      error: { code: "permission_denied", retryable: false },
    });
    expect(logs.filter((line) => line.includes("Inference failed"))).toEqual([
      expect.stringMatching(/^plugin windline-codex: Inference failed code=permission_denied retryable=false elapsedMs=\d+$/),
    ]);
    expect((await harness.readLog()).filter((entry) => entry.direction === "meta")).toHaveLength(0);
  } finally {
    await harness.dispose();
  }
});
