import type { ModelInfo } from "@windline/sdk";
import type { WindlineCodex } from "./codex.js";

const usage = `Usage
  windline plugin codex migrate-secrets
  windline plugin codex login [--device-code]
  windline plugin codex logout [--json]
  windline plugin codex status [--json]
  windline plugin codex models [--json]
  windline plugin codex --help`;

function printHelp(command?: string): void {
  if (command === "login") {
    console.log("Usage\n  windline plugin codex login [--device-code]");
  } else if (command === "logout") {
    console.log("Usage\n  windline plugin codex logout [--json]");
  } else if (command === "status") {
    console.log("Usage\n  windline plugin codex status [--json]");
  } else if (command === "models") {
    console.log("Usage\n  windline plugin codex models [--json]");
  } else {
    console.log(usage);
  }
}

function cleanTerminalText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return cleanTerminalText(error.message);
  return "Codex command failed.";
}

function printStatus(status: Awaited<ReturnType<WindlineCodex["cliStatus"]>>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(status));
    return;
  }
  if (!status.signedIn) {
    console.log(status.authSource === "config"
      ? "Signed out of the isolated Codex home. API key authentication is managed by windline-codex configuration."
      : "Signed out of the isolated Codex home.");
  } else if (status.authSource === "config") {
    console.log(`Authentication is managed by windline-codex configuration${status.accountType ? ` (account type: ${cleanTerminalText(status.accountType)})` : ""}.`);
  } else {
    console.log(`Signed in to the isolated Codex home${status.accountType ? ` (account type: ${cleanTerminalText(status.accountType)})` : ""}.`);
  }
}

function printModels(models: ModelInfo[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(models));
    return;
  }
  if (!models.length) {
    console.log("No models returned.");
    return;
  }
  for (const model of models) {
    console.log(`${cleanTerminalText(model.id)}\t${cleanTerminalText(model.label)}`);
  }
}

export async function runCodexCli(codex: WindlineCodex, args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === "--help" && rest.length === 0) {
    printHelp();
    return 0;
  }
  if (rest.length === 1 && rest[0] === "--help" && ["login", "logout", "status", "models"].includes(command)) {
    printHelp(command);
    return 0;
  }

  if (command === "login") {
    const deviceCode = rest.length === 1 && rest[0] === "--device-code";
    if (rest.length !== 0 && !deviceCode) {
      console.error(usage);
      return 2;
    }
    try {
      await codex.cliLogin(deviceCode, (prompt) => {
        console.log(deviceCode ? "Open this verification URL:" : "Open this ChatGPT sign-in URL:");
        console.log(prompt.url);
        if (prompt.userCode) console.log(`Enter code: ${prompt.userCode}`);
        console.log("Waiting for ChatGPT login to finish...");
      });
      console.log("ChatGPT login completed.");
      return 0;
    } catch (error) {
      console.error(errorText(error));
      return 1;
    }
  }

  if (command === "status") {
    const json = rest.length === 1 && rest[0] === "--json";
    if (rest.length !== 0 && !json) {
      console.error(usage);
      return 2;
    }
    try {
      printStatus(await codex.cliStatus(), json);
      return 0;
    } catch (error) {
      console.error(errorText(error));
      return 1;
    }
  }

  if (command === "logout") {
    const json = rest.length === 1 && rest[0] === "--json";
    if (rest.length !== 0 && !json) {
      console.error(usage);
      return 2;
    }
    try {
      const configuredApiKey = await codex.cliLogout();
      if (json) console.log(JSON.stringify({ loggedOut: true, configuredApiKey }));
      else console.log(configuredApiKey
        ? "Logged out of the isolated Codex home. An API key remains configured for Windline provider use."
        : "Logged out of the isolated Codex home.");
      return 0;
    } catch (error) {
      console.error(errorText(error));
      return 1;
    }
  }

  if (command === "models") {
    const json = rest.length === 1 && rest[0] === "--json";
    if (rest.length !== 0 && !json) {
      console.error(usage);
      return 2;
    }
    try {
      printModels(await codex.cliModels(), json);
      return 0;
    } catch (error) {
      console.error(errorText(error));
      return 1;
    }
  }

  console.error(usage);
  return 2;
}
