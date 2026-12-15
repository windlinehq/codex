import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ContextHandoff, HandoffEntry } from "@windline/sdk";
import { canResume, missedHistory, SessionCache, type SessionRecord } from "../src/session.js";

const roots: string[] = [];
const ownProvider = "windline-codex";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "windline-codex-session-"));
  roots.push(path);
  return path;
}

function entry(id: string, overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    id,
    seq: 1,
    role: "user",
    kind: "message",
    status: "completed",
    parts: [{ type: "text", text: id }],
    hash: `hash-${id}`,
    createdAt: 1,
    ...overrides,
  };
}

function handoff(entries: HandoffEntry[], inputId?: string): ContextHandoff {
  return {
    version: 1,
    sessionId: "session/test",
    target: { provider: ownProvider, model: "gpt-test" },
    entries,
    ...(inputId ? { input: { fromEntryId: inputId } } : {}),
    tools: [],
  };
}

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    threadId: "thread-1",
    compatibility: "compat-a",
    model: "gpt-test",
    seen: [],
    served: [],
    compactions: [],
    ...overrides,
  };
}

describe("SessionCache", () => {
  test("round-trips a validated record under a hashed session key", async () => {
    const root = await makeRoot();
    const cache = new SessionCache(root);
    const value = record({
      cwd: "/workspace",
      effort: "high",
      seen: [{ id: "entry-a", hash: "abc" }],
      served: ["run-a"],
      compactions: [{ owner: "harness", provider: ownProvider, summary: null, coversThroughMessageId: "entry-a" }],
      contextTokens: 900,
    });

    await cache.set("../../unsafe/session", value);
    expect(await cache.get("../../unsafe/session")).toEqual(value);

    const names = await readdir(join(root, "sessions"));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    expect(names[0]).not.toContain("unsafe");
  });

  test("treats corrupt, oversized, and expired records as cache misses", async () => {
    const root = await makeRoot();
    const key = "stale-key";
    const path = join(root, "sessions", `${createHash("sha256").update(key).digest("hex")}.json`);
    await mkdir(join(root, "sessions"), { recursive: true });
    await writeFile(path, JSON.stringify({ ...record(), threadId: { attacker: true } }));
    const cache = new SessionCache(root);
    expect(await cache.get(key)).toBeUndefined();

    await cache.set(key, record());
    await truncate(path, 16 * 1024 * 1024 + 1);
    expect(await cache.get(key)).toBeUndefined();

    await cache.set(key, record());
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await utimes(path, old, old);
    expect(await new SessionCache(root, 1).get(key)).toBeUndefined();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("does not follow a symlinked record when reading or deleting", async () => {
    const root = await makeRoot();
    const key = "link-key";
    const directory = join(root, "sessions");
    const target = join(root, "outside.json");
    const cache = new SessionCache(root);
    await cache.set("seed", record());
    await writeFile(target, JSON.stringify(record({ threadId: "outside" })));
    const path = join(directory, `${createHash("sha256").update(key).digest("hex")}.json`);
    await symlink(target, path);

    expect(await cache.get(key)).toBeUndefined();
    await cache.delete(key);
    expect(JSON.parse(await readFile(target, "utf8")).threadId).toBe("outside");
  });

  test("rejects invalid keys and invalid records before writing", async () => {
    const cache = new SessionCache(await makeRoot());
    await expect(cache.get("")).rejects.toThrow("Session id");
    await expect(cache.set("id", { ...record(), threadId: "" })).rejects.toThrow("Invalid session cache record");
    expect(() => new SessionCache("/tmp/cache", Number.NaN)).toThrow("ttlDays");
    expect(() => new SessionCache("/tmp/cache", 366)).toThrow("ttlDays");
  });
});

describe("session compatibility and missed history", () => {
  test("resumes a linear transcript and permits unseen entries after the cache head", () => {
    const old = [entry("a"), entry("b", { seq: 2 })];
    const cached = record({ seen: old.map(({ id, hash }) => ({ id, hash })) });
    expect(canResume(cached, handoff([...old, entry("c", { seq: 3 })]), "compat-a")).toBe(true);
    expect(canResume(cached, handoff(old, "a"), "compat-b")).toBe(false);
  });

  test("rejects missing, changed, reordered, and middle-inserted history", () => {
    const a = entry("a");
    const b = entry("b", { seq: 2 });
    const c = entry("c", { seq: 3 });
    const cached = record({ seen: [a, b, c].map(({ id, hash }) => ({ id, hash })) });
    expect(canResume(cached, handoff([a, b]), "compat-a")).toBe(false);
    expect(canResume(cached, handoff([a, { ...b, hash: "edited" }, c]), "compat-a")).toBe(false);
    expect(canResume(cached, handoff([a, c, b]), "compat-a")).toBe(false);
    expect(canResume(cached, handoff([a, entry("inserted"), b, c]), "compat-a")).toBe(false);
  });

  test("accepts first-seen entries Codex itself served, but only for a recorded run", () => {
    const old = entry("old");
    const own = entry("assistant-answer", {
      role: "assistant",
      origin: { provider: ownProvider, model: "gpt-test", runId: "run-1" },
    });
    const latest = entry("latest", { seq: 3 });
    const cached = record({
      seen: [{ id: old.id, hash: old.hash }, { id: latest.id, hash: latest.hash }],
      served: ["run-1"],
    });
    expect(canResume(cached, handoff([old, own, latest]), "compat-a")).toBe(true);
    expect(canResume({ ...cached, served: [] }, handoff([old, own, latest]), "compat-a")).toBe(false);
  });

  test("resumes a previously imported foreign compaction and requires a report for new Codex compaction", () => {
    const summary = entry("compact-1", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "plugin", summary: "summary", coversThroughMessageId: "old" }],
    });
    const observed = record({ seen: [{ id: summary.id, hash: summary.hash }] });
    expect(canResume(observed, handoff([summary]), "compat-a")).toBe(true);
    expect(canResume(record(), handoff([summary]), "compat-a")).toBe(false);

    const own = entry("own-compact", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "harness", provider: ownProvider, summary: null, coversThroughMessageId: "old" }],
    });
    expect(canResume(observed, handoff([own]), "compat-a")).toBe(false);
    const recorded = record({ compactions: [{ owner: "harness", provider: ownProvider, summary: null, coversThroughMessageId: "old" }] });
    expect(canResume(recorded, handoff([own]), "compat-a")).toBe(true);
    expect(canResume(recorded, handoff([entry("other", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "harness", provider: "windline-claudecode", summary: "foreign", coversThroughMessageId: "old" }],
    })]), "compat-a")).toBe(false);
  });

  test("keeps a Codex thread warm when its recorded opaque compaction removes the covered prefix", () => {
    const old = entry("old");
    const tail = entry("tail", { seq: 2 });
    const compact = entry("compact", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "harness", provider: ownProvider, summary: null, coversThroughMessageId: "old" }],
    });
    const current = entry("current", { seq: 4 });
    const cached = record({
      seen: [old, tail].map(({ id, hash }) => ({ id, hash })),
      compactions: [{ owner: "harness", provider: ownProvider, summary: null, coversThroughMessageId: "old" }],
    });
    const currentHandoff = handoff([compact, tail, current], "current");
    expect(canResume(cached, currentHandoff, "compat-a")).toBe(true);
    expect(missedHistory(cached, currentHandoff)).toEqual([]);
  });

  test("imports only missing prior history on a valid record", () => {
    const a = entry("a");
    const b = entry("b", { seq: 2 });
    const current = entry("current", { seq: 3 });
    const cached = record({ seen: [{ id: "a", hash: "hash-a" }] });
    expect(missedHistory(cached, handoff([a, b, current], "current")).map((item) => item.id)).toEqual(["b"]);
  });

  test("rebuilds from full readable canonical history on divergence and skips opaque compaction markers", () => {
    const old = entry("a");
    const diverged = entry("a", { parts: [{ type: "text", text: "edited" }] });
    const opaque = entry("opaque", {
      kind: "compaction",
      parts: [{ type: "compaction", owner: "harness", provider: "windline-claudecode", summary: null, coversThroughMessageId: "a" }],
    });
    const current = entry("current", { seq: 3 });
    expect(missedHistory(record({ seen: [{ id: old.id, hash: old.hash }] }), handoff([diverged, opaque, current], "current"))
      .map((item) => item.id)).toEqual(["a"]);
    expect(missedHistory(undefined, handoff([old, opaque, current], "current")).map((item) => item.id)).toEqual(["a"]);
  });

  test("does not re-import entries from a run Codex already served", () => {
    const own = entry("own-answer", {
      role: "assistant",
      origin: { provider: ownProvider, model: "gpt-test", runId: "run-1" },
    });
    const current = entry("current", { seq: 2 });
    const cached = record({ served: ["run-1"] });
    expect(missedHistory(cached, handoff([own, current], "current"))).toEqual([]);
  });
});
