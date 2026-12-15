import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dataDir = process.cwd();
const countPath = join(dataDir, "auth-process-count");
const scenarioPath = join(dataDir, "auth-scenario.json");
const logPath = join(dataDir, "auth-rpc.jsonl");
const processIndex = (existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) : 0) + 1;
const scenario = existsSync(scenarioPath) ? JSON.parse(readFileSync(scenarioPath, "utf8")) : {};
writeFileSync(countPath, String(processIndex));

function record(direction, message) {
  appendFileSync(logPath, `${JSON.stringify({ direction, message })}\n`);
}

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ id, result })}\n`);
}

function notify(method, params) {
  process.stdout.write(`${JSON.stringify({ method, params })}\n`);
}

function sanitized(message) {
  if (message.method !== "account/login/start") return message;
  return {
    ...message,
    params: { type: message.params?.type, apiKeyPresent: typeof message.params?.apiKey === "string" },
  };
}

const codexConfig = readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
record("meta", {
  processIndex,
  codexHome: process.env.CODEX_HOME,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  openAiApiKeyPresent: Object.hasOwn(process.env, "OPENAI_API_KEY"),
  codexConfig,
});

const defaultAccount = {
  account: { type: "chatgpt", email: "fixture@example.test", workspaceName: "Fixture Workspace" },
  userId: "fixture-chatgpt-user",
  requiresOpenaiAuth: false,
};

const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const message = JSON.parse(line);
  record("client", sanitized(message));
  if (message.method === "initialized") return;

  switch (message.method) {
    case "initialize":
      respond(message.id, { ready: true });
      return;
    case "account/login/start":
      if (scenario.failLogin) {
        process.stdout.write(`${JSON.stringify({
          id: message.id,
          error: { code: -32000, message: "fixture rejected credentials" },
        })}\n`);
      } else {
        if (scenario.emitAccountUpdatedOnLogin) {
          notify("account/updated", {});
          notify("account/updated", {});
        }
        respond(message.id, { type: "apiKey" });
      }
      return;
    case "account/read":
      respond(message.id, scenario.account ?? defaultAccount);
      return;
    case "model/list":
      if (processIndex === 1 && scenario.crashFirstModelList) {
        process.exit(17);
        return;
      }
      respond(message.id, {
        data: [{
          id: "gpt-fixture",
          displayName: "Fixture Model",
          inputModalities: ["text"],
          supportedReasoningEfforts: [],
        }],
        nextCursor: null,
      });
      return;
    case "thread/start":
      respond(message.id, { thread: { id: "fixture-thread" } });
      return;
    case "turn/start":
      notify("item/completed", {
        threadId: message.params.threadId,
        item: { id: "fixture-message", type: "agentMessage", text: "fixture result", status: "completed" },
      });
      notify("turn/completed", {
        threadId: message.params.threadId,
        turn: { id: "fixture-turn", status: "completed" },
      });
      respond(message.id, { turn: { id: "fixture-turn" } });
      return;
    default:
      if (message.id !== undefined) respond(message.id, {});
  }
});

process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1_000);
