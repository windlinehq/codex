import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { CompactionReport, ContextHandoff, HandoffEntry, TokenUsage } from "@windline/sdk";

const CODEX_PROVIDER = "windline-codex";
const DEFAULT_TTL_DAYS = 30;
const MAX_TTL_DAYS = 365;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_SEEN = 100_000;
const MAX_LIST = 20_000;
const MAX_STRING = 16_384;

export type SessionRecord = {
  threadId: string;
  compatibility: string;
  model: string;
  cwd?: string;
  effort?: string;
  seen: { id: string; hash: string }[];
  served: string[];
  compactions: CompactionReport[];
  contextTokens?: number;
};

/**
 * A rebuildable, TTL limited cache. Session identifiers are never used as path
 * components: the filename is a SHA-256 digest and cache contents are validated
 * again every time they are read.
 */
export class SessionCache {
  private readonly directory: string;
  private readonly ttlMs: number;

  constructor(dataDir: string, ttlDays = DEFAULT_TTL_DAYS) {
    if (typeof dataDir !== "string" || dataDir.length === 0) {
      throw new TypeError("Session cache dataDir must be a non-empty path.");
    }
    if (!Number.isFinite(ttlDays) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS) {
      throw new RangeError(`Session cache ttlDays must be between 1 and ${MAX_TTL_DAYS}.`);
    }
    this.directory = resolve(dataDir, "sessions");
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    const path = this.pathFor(sessionId);
    if (!(await isSafeDirectory(this.directory))) return undefined;

    let handle;
    try {
      handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile()) return undefined;
      if (Date.now() - stat.mtimeMs > this.ttlMs || stat.size > MAX_RECORD_BYTES) {
        await handle.close();
        handle = undefined;
        await unlink(path).catch(ignoreMissing);
        return undefined;
      }
      const text = await handle.readFile({ encoding: "utf8" });
      const decoded: unknown = JSON.parse(text);
      return parseRecord(decoded);
    } catch (error) {
      // A corrupt or otherwise unreadable cache is a miss. The canonical
      // transcript remains the source of truth and can rebuild it.
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async set(sessionId: string, record: SessionRecord): Promise<void> {
    const path = this.pathFor(sessionId);
    const safeRecord = parseRecord(record);
    if (!safeRecord) throw new TypeError("Invalid session cache record.");

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await isSafeDirectory(this.directory))) {
      throw new Error("Session cache path must be a directory, not a symbolic link.");
    }
    await chmod(this.directory, 0o700);

    const serialized = JSON.stringify(safeRecord);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) {
      throw new RangeError("Session cache record is too large.");
    }

    const tempPath = join(this.directory, `.${basename(path)}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(tempPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
        0o600);
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      // rename replaces a destination symlink itself; it never follows it.
      await rename(tempPath, path);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(tempPath).catch(ignoreMissing);
      throw error;
    }
  }

  async delete(sessionId: string): Promise<void> {
    const path = this.pathFor(sessionId);
    if (!(await isSafeDirectory(this.directory))) return;
    // unlink removes a symlink itself instead of following its target.
    await unlink(path).catch(ignoreMissing);
  }

  private pathFor(sessionId: string): string {
    if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 4096) {
      throw new TypeError("Session id must be a non-empty string of at most 4096 characters.");
    }
    const key = createHash("sha256").update(sessionId, "utf8").digest("hex");
    return join(this.directory, `${key}.json`);
  }
}

type EvaluatedHistory =
  | { valid: false }
  | {
      valid: true;
      seenMap: Map<string, { index: number; hash: string }>;
      servedSet: Set<string>;
      inputIndex: number;
    };

function evaluateRecordHistory(
  record: SessionRecord,
  handoff: ContextHandoff,
  trustedHandoff: boolean,
): EvaluatedHistory {
  try {
    if (!isRecordShape(record) || (!trustedHandoff && !isHandoffShape(handoff))) return { valid: false };
    const entries = handoff.entries;
    const positions = new Map<string, { index: number; hash: string }>();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (positions.has(entry.id)) return { valid: false };
      positions.set(entry.id, { index, hash: entry.hash });
    }

    const inputId = handoff.input?.fromEntryId;
    const inputIndex = inputId !== undefined ? (positions.get(inputId)?.index ?? -1) : entries.length;
    if (inputId !== undefined && inputIndex < 0) return { valid: false };

    const seenMap = new Map<string, { index: number; hash: string }>();
    for (let i = 0; i < record.seen.length; i += 1) {
      const seen = record.seen[i]!;
      if (seenMap.has(seen.id)) return { valid: false };
      seenMap.set(seen.id, { index: i, hash: seen.hash });
    }

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      for (const part of entry.parts) {
        if (part.type !== "compaction") continue;
        // A plugin or foreign harness compaction is safe to resume only when this
        // exact entry was already imported into the cached native thread.
        const seen = seenMap.get(entry.id);
        const isSeen = seen !== undefined && seen.hash === entry.hash;
        if (!isSeen && (index !== 0 || !matchingOwnCompaction(record, entry))) return { valid: false };
      }
    }

    let compactionBoundaryIndex = -1;
    const leading = entries[0];
    if (leading && matchingOwnCompaction(record, leading)) {
      for (const part of leading.parts) {
        if (part.type !== "compaction") continue;
        const boundary = seenMap.get(part.coversThroughMessageId);
        if (boundary !== undefined && boundary.index > compactionBoundaryIndex) {
          compactionBoundaryIndex = boundary.index;
        }
      }
    }

    let previousIndex = -1;
    for (let i = 0; i < record.seen.length; i += 1) {
      const seen = record.seen[i]!;
      const current = positions.get(seen.id);
      if (!current) {
        if (i <= compactionBoundaryIndex) continue;
        return { valid: false };
      }
      if (current.hash !== seen.hash || current.index <= previousIndex) return { valid: false };
      previousIndex = current.index;
    }

    const servedSet = new Set(record.served);
    for (let index = 0; index < entries.length && index < previousIndex; index += 1) {
      const entry = entries[index]!;
      if (seenMap.has(entry.id) || wasServedByCodexSet(servedSet, entry) || matchingOwnCompaction(record, entry)) continue;
      return { valid: false };
    }
    return { valid: true, seenMap, servedSet, inputIndex };
  } catch {
    return { valid: false };
  }
}

export type ResumePlan = {
  canResume: boolean;
  missed: HandoffEntry[];
  allPrior: HandoffEntry[];
  seenMap?: Map<string, { index: number; hash: string }>;
  servedSet?: Set<string>;
};

/** Single-pass internal planner used by executeRun and compactSession. */
export function planResume(
  record: SessionRecord | undefined,
  handoff: ContextHandoff,
  compatibility: string | readonly string[],
  trustedHandoff = false,
): ResumePlan {
  if (!trustedHandoff && !isHandoffShape(handoff)) {
    return { canResume: false, missed: [], allPrior: [] };
  }
  const compatMatches = record !== undefined && (
    typeof compatibility === "string"
      ? record.compatibility === compatibility
      : compatibility.includes(record.compatibility)
  );
  if (record && compatMatches) {
    const evaluated = evaluateRecordHistory(record, handoff, true);
    if (evaluated.valid) {
      const missed: HandoffEntry[] = [];
      const allPrior: HandoffEntry[] = [];
      for (let i = 0; i < evaluated.inputIndex; i += 1) {
        const entry = handoff.entries[i]!;
        if (!isImportableEntry(entry)) continue;
        allPrior.push(entry);
        if (
          !evaluated.seenMap.has(entry.id) &&
          !wasServedByCodexSet(evaluated.servedSet, entry) &&
          !matchingOwnCompaction(record, entry)
        ) {
          missed.push(entry);
        }
      }
      return {
        canResume: true,
        missed,
        allPrior,
        seenMap: evaluated.seenMap,
        servedSet: evaluated.servedSet,
      };
    }
  }
  const prior = entriesBeforeInput(handoff);
  const allPrior: HandoffEntry[] = [];
  for (let i = 0; i < prior.length; i += 1) {
    const entry = prior[i]!;
    if (isImportableEntry(entry)) allPrior.push(entry);
  }
  return { canResume: false, missed: allPrior, allPrior };
}

/** Return true when the cached native thread still represents this handoff. */
export function canResume(
  record: SessionRecord,
  handoff: ContextHandoff,
  compatibility: string,
): boolean {
  if (!record || typeof record !== "object" || record.compatibility !== compatibility) return false;
  return evaluateRecordHistory(record, handoff, false).valid;
}

/**
 * Entries before the current input which a native Codex thread still needs to
 * import. On a diverged or foreign-compacted record, return the full readable
 * canonical history so the caller can rebuild from scratch.
 */
export function missedHistory(
  record: SessionRecord | undefined,
  handoff: ContextHandoff,
): HandoffEntry[] {
  if (!isHandoffShape(handoff)) return [];
  const prior = entriesBeforeInput(handoff);
  const readable: HandoffEntry[] = [];
  for (let i = 0; i < prior.length; i += 1) {
    const entry = prior[i]!;
    if (isImportableEntry(entry)) readable.push(entry);
  }
  if (!record) return readable;
  const evaluated = evaluateRecordHistory(record, handoff, true);
  if (!evaluated.valid) return readable;
  return readable.filter((entry) =>
    !evaluated.seenMap.has(entry.id) &&
    !wasServedByCodexSet(evaluated.servedSet, entry) &&
    !matchingOwnCompaction(record, entry),
  );
}

function entriesBeforeInput(handoff: ContextHandoff): HandoffEntry[] {
  if (!handoff.input) return handoff.entries;
  const boundary = handoff.entries.findIndex((entry) => entry.id === handoff.input!.fromEntryId);
  // Do not import an ambiguous handoff before turnInput rejects its boundary.
  return boundary < 0 ? [] : handoff.entries.slice(0, boundary);
}

function wasServedByCodexSet(servedSet: ReadonlySet<string>, entry: HandoffEntry): boolean {
  return entry.origin?.provider === CODEX_PROVIDER && typeof entry.origin.runId === "string" &&
    servedSet.has(entry.origin.runId);
}

function matchingOwnCompaction(record: SessionRecord, entry: HandoffEntry): boolean {
  return entry.parts.some((part) => part.type === "compaction" && part.owner === "harness" &&
    part.provider === CODEX_PROVIDER && record.compactions.some((report) => report.owner === "harness" &&
      report.provider === CODEX_PROVIDER && report.coversThroughMessageId === part.coversThroughMessageId &&
      (report.summary ?? null) === (part.summary ?? null)));
}

function isImportableEntry(entry: HandoffEntry): boolean {
  for (const part of entry.parts) {
    if (part.type === "compaction") return typeof part.summary === "string" && part.summary.length > 0;
  }
  return true;
}

function isHandoffShape(value: unknown): value is ContextHandoff {
  if (!isObject(value) || !Array.isArray(value.entries)) return false;
  return (value.input === undefined || (isObject(value.input) && typeof value.input.fromEntryId === "string")) &&
    value.entries.every((entry) => isObject(entry) && typeof entry.id === "string" &&
    typeof entry.hash === "string" && Array.isArray(entry.parts) &&
    entry.parts.every((part: unknown) => isObject(part) && typeof part.type === "string"));
}

function isRecordShape(value: unknown): value is SessionRecord {
  if (!isObject(value) || typeof value.threadId !== "string" || !value.threadId ||
      typeof value.compatibility !== "string" || typeof value.model !== "string" ||
      !Array.isArray(value.seen) || value.seen.length > MAX_SEEN ||
      !value.seen.every((item) => isObject(item) && typeof item.id === "string" && typeof item.hash === "string") ||
      !Array.isArray(value.served) || value.served.length > MAX_LIST ||
      !value.served.every((item) => typeof item === "string") ||
      !Array.isArray(value.compactions) || value.compactions.length > MAX_LIST ||
      !value.compactions.every(isOwnCompactionReport)) return false;
  if (value.cwd !== undefined && typeof value.cwd !== "string") return false;
  if (value.effort !== undefined && typeof value.effort !== "string") return false;
  if (value.contextTokens !== undefined && (!Number.isFinite(value.contextTokens) || value.contextTokens < 0)) return false;
  return true;
}

function isOwnCompactionReport(value: unknown): value is CompactionReport {
  return isObject(value) && value.owner === "harness" && value.provider === CODEX_PROVIDER &&
    typeof value.coversThroughMessageId === "string" &&
    (value.ownerPluginId === undefined || typeof value.ownerPluginId === "string") &&
    (value.summary === undefined || value.summary === null || typeof value.summary === "string") &&
    optionalFinite(value.tokensBefore) && optionalFinite(value.tokensAfter) &&
    (value.usage === undefined || isTokenUsage(value.usage));
}

function parseRecord(value: unknown): SessionRecord | undefined {
  if (!isRecordShape(value)) return undefined;
  if ([value.threadId, value.compatibility, value.model, value.cwd, value.effort]
    .some((item) => item !== undefined && item.length > MAX_STRING)) return undefined;
  if (value.seen.some((item) => item.id.length > MAX_STRING || item.hash.length > MAX_STRING) ||
      value.served.some((item) => item.length > MAX_STRING) ||
      value.compactions.some((item) => item.coversThroughMessageId.length > MAX_STRING ||
        (typeof item.summary === "string" && item.summary.length > MAX_STRING) ||
        (typeof item.ownerPluginId === "string" && item.ownerPluginId.length > MAX_STRING))) return undefined;

  return {
    threadId: value.threadId,
    compatibility: value.compatibility,
    model: value.model,
    ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
    ...(value.effort === undefined ? {} : { effort: value.effort }),
    seen: value.seen.map(({ id, hash }) => ({ id, hash })),
    served: [...value.served],
    compactions: value.compactions.map((item) => ({
      owner: "harness",
      provider: CODEX_PROVIDER,
      ...(typeof item.ownerPluginId === "string" ? { ownerPluginId: item.ownerPluginId } : {}),
      ...(item.summary === undefined ? {} : { summary: item.summary }),
      coversThroughMessageId: item.coversThroughMessageId,
      ...(item.tokensBefore === undefined ? {} : { tokensBefore: item.tokensBefore }),
      ...(item.tokensAfter === undefined ? {} : { tokensAfter: item.tokensAfter }),
      ...(item.usage === undefined ? {} : { usage: parseTokenUsage(item.usage)! }),
    })),
    ...(value.contextTokens === undefined ? {} : { contextTokens: value.contextTokens }),
  };
}

function optionalFinite(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isTokenUsage(value: unknown): value is TokenUsage {
  return isObject(value) && optionalFinite(value.inputTokens) && value.inputTokens !== undefined &&
    optionalFinite(value.outputTokens) && value.outputTokens !== undefined &&
    optionalFinite(value.reasoningTokens) && optionalFinite(value.cacheReadTokens) &&
    optionalFinite(value.cacheWriteTokens) && optionalFinite(value.contextTokens);
}

function parseTokenUsage(value: unknown): CompactionReport["usage"] {
  if (!isTokenUsage(value)) return undefined;
  return {
    inputTokens: value.inputTokens as number,
    outputTokens: value.outputTokens as number,
    ...(value.reasoningTokens === undefined ? {} : { reasoningTokens: value.reasoningTokens as number }),
    ...(value.cacheReadTokens === undefined ? {} : { cacheReadTokens: value.cacheReadTokens as number }),
    ...(value.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: value.cacheWriteTokens as number }),
    ...(value.contextTokens === undefined ? {} : { contextTokens: value.contextTokens as number }),
  };
}

function isObject(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function isSafeDirectory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function ignoreMissing(error: unknown): void {
  if (!isMissing(error)) throw error;
}

function errorCode(error: unknown): unknown {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return undefined;
  return (error as { code?: unknown }).code;
}
