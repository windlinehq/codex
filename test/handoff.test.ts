import { describe, expect, test } from "bun:test";
import type { ContextHandoff, HandoffEntry, InferenceRunRequest } from "@windline/sdk";
import { historyItems, turnInput } from "../src/handoff.js";

function entry(
  id: string,
  role: HandoffEntry["role"],
  text: string,
  options: Partial<HandoffEntry> = {},
): HandoffEntry {
  return {
    id,
    seq: 1,
    role,
    kind: "message",
    status: "completed",
    parts: [{ type: "text", text }],
    hash: `hash-${id}`,
    createdAt: 1,
    ...options,
  };
}

function baseHandoff(entries: HandoffEntry[], inputId?: string): ContextHandoff {
  return {
    version: 1,
    sessionId: "s-1",
    target: { provider: "windline-codex", model: "gpt-test" },
    entries,
    ...(inputId ? { input: { fromEntryId: inputId } } : {}),
    tools: [],
  };
}

function itemText(item: any): string {
  return item.content.map((part: any) => part.text ?? "").join("\n");
}

describe("historyItems", () => {
  test("formats role-labeled context, readable compaction, status and untrusted framing", () => {
    const user = entry("u1", "user", "request", {
      untrusted: true,
      parts: [{ type: "text", text: "quoted prompt" }, { type: "reasoning", text: "private reasoning" }],
    });
    const assistant = entry("a1", "assistant", "answer", { seq: 2 });
    const compact = entry("c1", "assistant", "", {
      seq: 3,
      kind: "compaction",
      parts: [{ type: "compaction", owner: "plugin", summary: "prior summary", coversThroughMessageId: "a1" }],
    });

    const items = historyItems(baseHandoff([user, assistant, compact]), [user, assistant, compact], { tokenCap: 8_000 });
    expect(items).toHaveLength(4);
    expect(itemText(items[0])).toContain("Context handoff. Session: s-1");
    expect(itemText(items[1])).toContain("[History; user; entry=u1");
    expect(itemText(items[1])).toContain("<untrusted_history>");
    expect(itemText(items[1])).toContain("quoted prompt");
    expect(itemText(items[1])).not.toContain("private reasoning");
    expect((items[2] as any).role).toBe("assistant");
    expect(itemText(items[3])).toContain("prior summary");
  });

  test("keeps complete tool call and result groups and omits older entries under budget", () => {
    const firstUser = entry("first-user", "user", "first " + "f".repeat(900));
    const old = entry("old", "assistant", "old " + "o".repeat(8_000), { seq: 2 });
    const call = entry("call-entry", "assistant", "", {
      seq: 3,
      parts: [{ type: "tool_call", callId: "foreign-call-id", name: "query", input: { query: "q".repeat(6_000) } }],
    });
    const result = entry("result-entry", "tool", "", {
      seq: 4,
      parts: [{ type: "tool_result", callId: "foreign-call-id", name: "query", content: [{ type: "text", text: "r".repeat(6_000) }] }],
    });
    const newestUser = entry("new-user", "user", "new request", { seq: 5 });
    const newestAssistant = entry("new-assistant", "assistant", "new answer", { seq: 6 });
    const entries = [firstUser, old, call, result, newestUser, newestAssistant];
    const items = historyItems(baseHandoff(entries), entries, { tokenCap: 1_024 });
    const header = itemText(items[0]);
    const rendered = items.slice(1).map(itemText).join("\n");

    expect(rendered).toContain("first-user");
    expect(rendered).toContain("new-user");
    expect(rendered).toContain("new-assistant");
    expect(rendered).not.toContain("[History; assistant; entry=old");
    // The oversized pair is either retained together or omitted together.
    expect(rendered.includes("Tool call query")).toBe(rendered.includes("Tool result query"));
    expect(rendered).not.toContain("foreign-call-id");
    expect(header).toContain("omitted");
    expect(header).toContain("old");
  });

  test("keeps a fitting tool call and result pair together", () => {
    const call = entry("call", "assistant", "", {
      parts: [{ type: "tool_call", callId: "call-1", name: "lookup", input: { key: "value" } }],
    });
    const result = entry("result", "tool", "", {
      seq: 2,
      parts: [{ type: "tool_result", callId: "call-1", name: "lookup", content: [{ type: "text", text: "found" }] }],
    });
    const body = historyItems(baseHandoff([call, result]), [call, result], { tokenCap: 1_024 })
      .slice(1).map(itemText).join("\n");
    expect(body).toContain("Tool call lookup");
    expect(body).toContain("Tool result lookup");
  });

  test("caps tool arguments and keeps the result tail where exit details usually appear", () => {
    const call = entry("call", "assistant", "", {
      parts: [{ type: "tool_call", callId: "call-1", name: "run", input: { payload: "x".repeat(1_500) } }],
    });
    const output = `${"early".repeat(500)}\nEXIT=17\n${"tail".repeat(250)}`;
    const result = entry("result", "tool", "", {
      seq: 2,
      parts: [{ type: "tool_result", callId: "call-1", name: "run", content: [{ type: "text", text: output }] }],
    });
    const body = historyItems(baseHandoff([call, result]), [call, result], { tokenCap: 1_024 })
      .slice(1).map(itemText).join("\n");
    expect(body).toContain("[arguments shortened]");
    expect(body).toContain("EXIT=17");
    expect(body).toContain("tailtail");
    expect(body).not.toContain("ear early");
  });

  test("lists no more than twenty omitted ids and counts older omissions", () => {
    const entries = Array.from({ length: 26 }, (_, index) => entry(`entry-${index}`, "assistant", "x".repeat(12_000), { seq: index + 1 }));
    const header = itemText(historyItems(baseHandoff(entries), entries, { tokenCap: 1_024 })[0]);
    const shown = header.split("Omitted entry IDs, newest last: ")[1]!.split(". 6 older")[0]!;
    expect(shown.split(", ")).toHaveLength(20);
    expect(header).toContain("6 older omitted entries are not listed");
  });

  test("fails with a structural SDK InferenceError if new input cannot fit", () => {
    const input = entry("new-input", "user", "x".repeat(2_000), { seq: 1 });
    const handoff = baseHandoff([input], "new-input");
    expect(() => historyItems(handoff, [], { contextWindow: 4_000, contextTokens: 3_000 }))
      .toThrow(expect.objectContaining({ name: "InferenceError", code: "context_overflow", retryable: false }));
  });

  test("skips opaque foreign compaction records and includes attachment names only", () => {
    const opaque = entry("opaque", "assistant", "", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "harness", provider: "windline-claudecode", summary: null, coversThroughMessageId: "old" }],
    });
    const user = entry("u", "user", "look", {
      seq: 2,
      parts: [{ type: "attachment_ref", attachmentId: "blob-secret", kind: "image", mimeType: "image/png", name: "chart.png", sizeBytes: 10 }],
    });
    const items = historyItems(baseHandoff([opaque, user]), [opaque, user]);
    const text = items.map(itemText).join("\n");
    expect(text).toContain("chart.png");
    expect(text).not.toContain("blob-secret");
    expect(text).not.toContain("opaque");
  });

  test("returns no import items when there is no readable prior history", () => {
    const current = entry("current", "user", "new input");
    expect(historyItems(baseHandoff([current], "current"), [])).toEqual([]);
  });
});

describe("turnInput", () => {
  test("resolves new input image and text attachments inline without a scratch path", async () => {
    const user = entry("new-input", "user", "Describe these files", {
      parts: [
        { type: "text", text: "Describe these files" },
        { type: "attachment_ref", attachmentId: "img-1", kind: "image", mimeType: "image/png", name: "image.png", sizeBytes: 3 },
        { type: "attachment_ref", attachmentId: "txt-1", kind: "file", mimeType: "text/plain", name: "notes.txt", sizeBytes: 5 },
        { type: "attachment_ref", attachmentId: "audio-1", kind: "file", mimeType: "audio/wav", name: "voice.wav", sizeBytes: 5 },
        { type: "attachment_ref", attachmentId: "bin-1", kind: "file", mimeType: "application/pdf", name: "manual.pdf", sizeBytes: 8 },
      ],
    });
    const reads: string[] = [];
    const signal = new AbortController().signal;
    const result = await turnInput({ model: "gpt-test", handoff: baseHandoff([user], "new-input") }, {
      signal,
      attachments: {
        read: async (id, receivedSignal) => {
          expect(receivedSignal).toBe(signal);
          reads.push(id);
          if (id === "img-1") return { data: Buffer.from("img").toString("base64"), mimeType: "image/png" };
          if (id === "txt-1") return { data: Buffer.from("alpha\nbeta").toString("base64"), mimeType: "text/plain" };
          if (id === "audio-1") return { data: Buffer.from("audio").toString("base64"), mimeType: "audio/wav" };
          return { data: Buffer.from("%PDF-binary").toString("base64"), mimeType: "application/pdf" };
        },
      },
    });

    expect(reads).toEqual(["img-1", "txt-1", "audio-1", "bin-1"]);
    expect(result).toEqual([
      { type: "text", text: "Describe these files" },
      { type: "image", url: `data:image/png;base64,${Buffer.from("img").toString("base64")}` },
      { type: "text", text: "[Attached text file: notes.txt; text/plain]\nalpha\nbeta" },
      { type: "audio", url: `data:audio/wav;base64,${Buffer.from("audio").toString("base64")}` },
      { type: "text", text: expect.stringContaining("Unsupported attachment: manual.pdf; application/pdf") },
    ]);
    expect(JSON.stringify(result)).not.toContain("scratch");
  });

  test("does not resolve attachments in earlier history", async () => {
    const old = entry("old", "user", "old", {
      parts: [{ type: "attachment_ref", attachmentId: "old-blob", kind: "image", mimeType: "image/png", sizeBytes: 3 }],
    });
    const current = entry("current", "user", "new", { seq: 2 });
    let calls = 0;
    const items = await turnInput({ model: "gpt-test", handoff: baseHandoff([old, current], "current") }, {
      attachments: { read: async () => { calls += 1; return { data: "", mimeType: "image/png" }; } },
    });
    expect(calls).toBe(0);
    expect(items).toEqual([{ type: "text", text: "new" }]);
  });

  test("maps one-shot role history and inline media to user inputs", async () => {
    const messages: InferenceRunRequest["messages"] = [
      { id: "system", role: "system", parts: [{ type: "text", text: "system guidance" }] },
      { id: "assistant", role: "assistant", parts: [{ type: "text", text: "earlier answer" }] },
      { id: "user", role: "user", parts: [
        { type: "text", text: "What is in this picture?" },
        { type: "image", data: Buffer.from("pic").toString("base64"), mimeType: "image/jpeg" },
        { type: "file", data: Buffer.from("hello").toString("base64"), mimeType: "text/plain", name: "hello.txt" },
        { type: "file", data: Buffer.from("audio").toString("base64"), mimeType: "audio/mpeg", name: "voice.mp3" },
      ] },
    ];
    const result = await turnInput({ model: "gpt-test", messages }, {});
    expect(result[0]).toEqual({ type: "text", text: "[One-shot message; role=system]\nsystem guidance" });
    expect(result[1]).toEqual({ type: "text", text: "[One-shot message; role=assistant]\nearlier answer" });
    expect(result[2]).toEqual({ type: "text", text: "[One-shot message; role=user]\nWhat is in this picture?" });
    expect(result[3]).toEqual({ type: "image", url: `data:image/jpeg;base64,${Buffer.from("pic").toString("base64")}` });
    expect(result[4]).toEqual({ type: "text", text: "[Attached text file: hello.txt; text/plain]\nhello" });
    expect(result[5]).toEqual({ type: "audio", url: `data:audio/mpeg;base64,${Buffer.from("audio").toString("base64")}` });
    expect(JSON.stringify(result)).not.toContain("audio_url");
  });

  test("rejects unresolved or mismatched image attachments with clear errors", async () => {
    const image = entry("current", "user", "", {
      parts: [{ type: "attachment_ref", attachmentId: "img", kind: "image", mimeType: "image/png", sizeBytes: 1 }],
    });
    await expect(turnInput({ model: "gpt-test", handoff: baseHandoff([image], "current") }, {}))
      .rejects.toMatchObject({ code: "invalid_request" });
    await expect(turnInput({ model: "gpt-test", handoff: baseHandoff([image], "current") }, {
      attachments: { read: async () => ({ data: "eA==", mimeType: "application/pdf" }) },
    })).rejects.toMatchObject({ code: "provider_error" });
  });
});
