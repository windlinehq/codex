import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const countPath = join(process.cwd(), "transport-count");
const scenarioPath = join(process.cwd(), "transport-scenario.json");
const logPath = join(process.cwd(), "transport.jsonl");
const processIndex = (existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) : 0) + 1;
const scenario = existsSync(scenarioPath) ? JSON.parse(readFileSync(scenarioPath, "utf8")) : {};
writeFileSync(countPath, String(processIndex));

function record(direction, message) {
  appendFileSync(logPath, `${JSON.stringify({ direction, message })}\n`);
}

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ id, result })}\n`);
}

record("meta", {
  processIndex,
  codexHome: process.env.CODEX_HOME,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  openAiApiKeyPresent: Object.hasOwn(process.env, "OPENAI_API_KEY"),
});

const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const message = JSON.parse(line);
  record("client", message);
  if (message.method === "initialized") return;
  if (message.method === "initialize") {
    if (processIndex === 1 && scenario.mode === "malformed-first") {
      process.stdout.write("this is not JSON\n");
      return;
    }
    respond(message.id, { ready: true });
    if (processIndex === 1 && scenario.mode === "stdout-eof-first") {
      setTimeout(() => process.stdout.end(), 20);
    }
    return;
  }
  if (message.method === "retry" && processIndex === 1 && scenario.mode === "server-shutting-down-first") {
    process.stdout.write(`${JSON.stringify({
      id: message.id,
      error: { code: -32000, message: "server shutting down", data: { reason: "serverShuttingDown" } },
    })}\n`);
    return;
  }
  if (message.id !== undefined) respond(message.id, { processIndex });
});

process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1_000);
