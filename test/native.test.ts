import { describe, expect, test } from "bun:test";
import { nativeToolCapabilities, nativeToolResult } from "../src/native.js";

describe("nativeToolCapabilities", () => {
  test("reports standard and default-model tools without claiming they can be disabled", () => {
    const tools = nativeToolCapabilities();
    expect(tools.map((tool) => tool.name)).toEqual([
      "apply_patch",
      "exec",
      "wait",
      "send_message_to_user_async",
      "clock/sleep",
    ]);
    expect(tools.every((tool) => tool.enabledByDefault && !tool.canDisable)).toBe(true);
    expect(nativeToolCapabilities()).not.toBe(tools);
    expect(nativeToolCapabilities()[0]).not.toBe(tools[0]);
    expect(tools[1]?.description).toContain("disabling is unverified");
  });
});

describe("nativeToolResult", () => {
  test("keeps command output, exit code, and status", () => {
    const result = nativeToolResult({
      type: "commandExecution",
      command: "false",
      aggregatedOutput: "command output",
      exitCode: 17,
      status: "failed",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "command output" },
        { type: "text", text: "Exit code: 17\nStatus: failed" },
      ],
      isError: true,
    });
  });

  test("maps file changes and marks a declined patch as an error", () => {
    const result = nativeToolResult({
      type: "fileChange",
      changes: [
        { path: "src/example.ts", kind: "update", diff: "-old\n+new" },
        { path: "src/new.ts", kind: { type: "add" }, diff: "+new file" },
      ],
      status: "declined",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "update: src/example.ts\n-old\n+new" },
        { type: "text", text: '{"type":"add"}: src/new.ts\n+new file' },
        { type: "text", text: "Status: declined" },
      ],
      isError: true,
    });
  });

  test("preserves MCP content blocks and structured results", () => {
    const result = nativeToolResult({
      type: "mcpToolCall",
      status: "completed",
      result: {
        content: [
          { type: "text", text: "MCP text" },
          { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///guide", text: "guide text", mimeType: "text/plain" } },
        ],
        structuredContent: { count: 2, ok: true },
      },
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "MCP text" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "resource", uri: "file:///guide", text: "guide text", mimeType: "text/plain" },
        { type: "text", text: 'Structured content:\n{"count":2,"ok":true}' },
        { type: "text", text: "Status: completed" },
      ],
    });
  });

  test("includes MCP errors and marks failed and cancelled native calls", () => {
    const failed = nativeToolResult({
      type: "mcpToolCall",
      status: "failed",
      error: { message: "server unavailable" },
      result: { content: [{ type: "text", text: "partial output" }] },
    });
    const cancelled = nativeToolResult({ type: "collabAgentToolCall", status: "interrupted", tool: "wait" });

    expect(failed).toEqual({
      content: [
        { type: "text", text: "partial output" },
        { type: "text", text: "Status: failed" },
        { type: "text", text: "Error: server unavailable" },
      ],
      isError: true,
    });
    expect(cancelled).toMatchObject({ cancelled: true });
  });

  test("keeps recognized SDK error codes and cancellation state", () => {
    expect(nativeToolResult({
      type: "commandExecution",
      status: "interrupted",
      errorCode: "TOOL_RUN_CANCELLED",
    })).toEqual({
      content: [{ type: "text", text: "Status: interrupted" }],
      errorCode: "TOOL_RUN_CANCELLED",
      cancelled: true,
    });
  });
});
