import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { InferencePluginError } from "./errors.js";

const execute = promisify(execFile);

// Native tool registration depends on the CLI build as well as its model catalog.
// Only advertise a disabled registry on builds covered by the offline wire test.
const testedVersion = "codex-cli 0.178.0";

export async function prepareToolFreeCatalog(binary: string, codexHome: string, scratch: string) {
  const home = await mkdtemp(join(scratch, "catalog-"));
  const path = join(codexHome, "windline-models.json");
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
    if (version.stdout.trim() !== testedVersion) {
      throw new InferencePluginError("provider_unavailable", `disableCodexTools requires ${testedVersion}. This CLI build has not been verified.`);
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
    return { path, models };
  } catch (error) {
    if (error instanceof InferencePluginError) throw error;
    throw new InferencePluginError("provider_unavailable", "Could not prepare the bundled Codex model catalog for disableCodexTools.");
  } finally {
    await rm(temporary, { force: true });
    await rm(home, { recursive: true, force: true });
  }
}
