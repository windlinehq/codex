import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { InferencePluginError } from "./errors.js";

const execute = promisify(execFile);

// Native tool registration depends on the CLI build as well as its model catalog.
// Only advertise a disabled registry on builds covered by the offline wire test.
export const testedVersions: readonly string[] = ["codex-cli 0.178.0", "codex-cli 0.180.0"];

const CATALOG_CACHE_MAX = 32;
const catalogCache = new Map<string, { path: string; models: Set<string> }>();

async function binaryCacheKey(binary: string, codexHome: string): Promise<string | undefined> {
  let candidate: string | undefined;
  if (binary.includes("/") || binary.includes("\\")) {
    candidate = binary;
  } else {
    const pathEnv = process.env.PATH ?? "";
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const full = join(dir, binary);
      try {
        const st = await stat(full);
        if (st.isFile()) {
          candidate = full;
          break;
        }
      } catch {
        // Keep searching PATH.
      }
    }
  }
  if (!candidate) return undefined;
  try {
    const resolved = await realpath(candidate);
    const st = await stat(resolved);
    if (!st.isFile()) return undefined;
    return `${codexHome}\u0000${resolved}\u0000${st.mtimeMs}\u0000${st.size}`;
  } catch {
    return undefined;
  }
}

async function isNonEmptyRegularFile(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    return st.isFile() && !st.isSymbolicLink() && st.size > 0;
  } catch {
    return false;
  }
}

export async function prepareToolFreeCatalog(binary: string, codexHome: string, scratch: string) {
  const path = join(codexHome, "windline-models.json");
  const cacheKey = await binaryCacheKey(binary, codexHome);
  if (cacheKey) {
    const cached = catalogCache.get(cacheKey);
    if (cached && cached.path === path && await isNonEmptyRegularFile(path)) {
      return { path: cached.path, models: new Set(cached.models) };
    }
  }
  const home = await mkdtemp(join(scratch, "catalog-"));
  const temporary = path + "." + randomUUID();
  try {
    const options = {
      cwd: scratch,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: home, SystemRoot: process.env.SystemRoot },
      timeout: 10_000,
      killSignal: "SIGKILL" as const,
      maxBuffer: 16 * 1024 * 1024,
    };
    const version = await execute(binary, ["--version"], options);
    if (!testedVersions.includes(version.stdout.trim())) {
      throw new InferencePluginError("provider_unavailable", `disableCodexTools requires ${testedVersions.join(" or ")}. This CLI build has not been verified.`);
    }
    const { stdout } = await execute(binary, ["debug", "models", "--bundled"], options);
    const catalog = JSON.parse(stdout);
    if (!Array.isArray(catalog?.models) || !catalog.models.length) throw new Error("Empty model catalog.");
    const models = new Set<string>();
    for (const model of catalog.models) {
      if (typeof model?.slug !== "string" || !model.slug || models.has(model.slug)) throw new Error("Invalid model catalog.");
      models.add(model.slug);
      model.tool_mode = "direct";
      model.apply_patch_tool_type = null;
      model.experimental_supported_tools = [];
      model.supports_search_tool = false;
    }
    await writeFile(temporary, JSON.stringify(catalog), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
    if (cacheKey) {
      if (catalogCache.size >= CATALOG_CACHE_MAX && !catalogCache.has(cacheKey)) {
        const oldest = catalogCache.keys().next().value;
        if (oldest !== undefined) catalogCache.delete(oldest);
      }
      catalogCache.set(cacheKey, { path, models: new Set(models) });
    }
    return { path, models };
  } catch (error) {
    if (error instanceof InferencePluginError) throw error;
    throw new InferencePluginError("provider_unavailable", "Could not prepare the bundled Codex model catalog for disableCodexTools.");
  } finally {
    await rm(temporary, { force: true });
    await rm(home, { recursive: true, force: true });
  }
}
