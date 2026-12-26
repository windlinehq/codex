import type { CliDocSpec, PluginCliHost } from "@windline/sdk";
import type { CodexLoginPrompt, WindlineCodex } from "./codex.js";

export const codexCliDoc: CliDocSpec = {
  title: "Windline Codex",
  command: "windline plugin codex",
  sections: [
    { title: "Account", commands: [
      { name: "setup", hint: "Check the executable and set up authentication", flags: [
        { flag: "--json", hint: "Print setup guidance as JSON" },
      ], tip: "Run in a terminal to configure Codex or sign in to ChatGPT." },
      { name: "status", hint: "Show authentication status", args: "[--json]" },
      { name: "login", hint: "Sign in to ChatGPT", args: "[--device-code]", flags: [
        { flag: "--device-code", hint: "Use a verification code" },
      ] },
      { name: "logout", hint: "Sign out of the isolated Codex home", args: "[--json]" },
      { name: "migrate-secrets", hint: "Migrate the isolated login to secret storage" },
    ] },
    { title: "Catalog", commands: [
      { name: "models", hint: "List available Codex models", args: "[--json]" },
    ] },
  ],
};

const usage = `Usage
  windline plugin codex setup [--json]
  windline plugin codex migrate-secrets
  windline plugin codex login [--device-code]
  windline plugin codex logout [--json]
  windline plugin codex status [--json]
  windline plugin codex models [--json]
  windline plugin codex --help`;

function out(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.out(text); else console.log(text); }

export function showCodexLoginPrompt(cli: PluginCliHost | undefined, deviceCode: boolean, prompt: CodexLoginPrompt): void {
  out(cli, deviceCode ? "Open this verification URL:" : "Open this ChatGPT sign-in URL:");
  out(cli, prompt.url);
  if (prompt.userCode) out(cli, `Enter code: ${prompt.userCode}`);
  out(cli, "Waiting for ChatGPT login to finish...");
}
function err(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.err(text); else console.error(text); }
function cleanTerminalText(value: string): string { return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim(); }
function errorText(error: unknown): string { return error instanceof Error && error.message ? cleanTerminalText(error.message) : "Codex command failed."; }
function usageFailure(cli: PluginCliHost | undefined, message: string, topic?: readonly string[]): number {
  if (cli?.interactive) return cli.printUsageError(message, codexCliDoc, topic);
  err(cli, usage); return 2;
}
function runtimeFailure(cli: PluginCliHost | undefined, error: unknown): number {
  if (cli?.isCancelled(error)) return cli.printError(error);
  const message = errorText(error);
  err(cli, cli?.ui.color ? cli.ui.pc.red(cli.terminalLine(message)) : message); return 1;
}
function printStatus(status: Awaited<ReturnType<WindlineCodex["cliStatus"]>>, json: boolean, cli?: PluginCliHost): void {
  if (json) { out(cli, JSON.stringify(status)); return; }
  let text: string;
  if (!status.signedIn) text = status.authSource === "config"
    ? "Signed out of the isolated Codex home. API key authentication is managed by windline-codex configuration."
    : "Signed out of the isolated Codex home.";
  else if (status.authSource === "config") text = `Authentication is managed by windline-codex configuration${status.accountType ? ` (account type: ${cleanTerminalText(status.accountType)})` : ""}.`;
  else text = `Signed in to the isolated Codex home${status.accountType ? ` (account type: ${cleanTerminalText(status.accountType)})` : ""}.`;
  out(cli, !status.signedIn && cli?.ui.color ? cli.ui.pc.yellow(text) : text);
}
function printModels(models: Awaited<ReturnType<WindlineCodex["cliModels"]>>, json: boolean, cli?: PluginCliHost): void {
  if (json) { out(cli, JSON.stringify(models)); return; }
  if (!models.length) { out(cli, cli?.ui.color ? cli.emptyHint("No models returned.") : "No models returned."); return; }
  if (cli?.ui.color) out(cli, cli.table(["ID", "Label"], models.map((m) => [cleanTerminalText(m.id), cleanTerminalText(m.label)])));
  else for (const model of models) out(cli, `${cleanTerminalText(model.id)}\t${cleanTerminalText(model.label)}`);
}

/** Resolve only menu-selected commands before NativeLogin sees the command. */
export async function resolveCodexCliArgs(args: readonly string[], cli?: PluginCliHost): Promise<readonly string[] | undefined> {
  if (args.length !== 0 || !cli?.interactive) return args;
  const selected = await cli.browseMenu(codexCliDoc);
  if (!selected) return undefined;
  if (selected[0] === "login") {
    const mode = await cli.prompts.select("Choose a ChatGPT login method", [
      { value: "browser", label: "Browser login", hint: "Open the ChatGPT sign-in URL" },
      { value: "device", label: "Device code", hint: "Use a verification code" },
    ]);
    return mode === "device" ? ["login", "--device-code"] : ["login"];
  }
  return selected;
}

export async function runCodexCli(
  codex: WindlineCodex,
  inputArgs: readonly string[],
  cli?: PluginCliHost,
  setup?: (args: readonly string[]) => Promise<number>,
): Promise<number> {
  const topic = cli ? cli.parseHelpTopic(inputArgs, codexCliDoc)
    : inputArgs[0] === "help" ? inputArgs.slice(1)
      : inputArgs.length === 1 && ["--help", "-h"].includes(inputArgs[0]!) ? []
        : inputArgs.length === 2 && ["--help", "-h"].includes(inputArgs[1]!) ? [inputArgs[0]!] : undefined;
  if (topic) {
    if (cli) {
      const rendered = cli.renderHelp(codexCliDoc, topic);
      if (rendered) { out(cli, rendered); return 0; }
      return usageFailure(cli, "Unknown help topic.", []);
    }
    out(cli, usage); return 0;
  }
  const [command, ...rest] = inputArgs;
  if (!command) { out(cli, usage); return 0; }
  if (command === "setup" && setup) return setup(rest);

  if (command === "login") {
    const deviceCode = rest.length === 1 && rest[0] === "--device-code";
    if (rest.length !== 0 && !deviceCode) return usageFailure(cli, "Check the arguments for login.", ["login"]);
    try {
      await codex.cliLogin(deviceCode, prompt => showCodexLoginPrompt(cli, deviceCode, prompt));
      const text = "ChatGPT login completed.";
      out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text); return 0;
    } catch (error) { return runtimeFailure(cli, error); }
  }

  if (command === "status" || command === "logout" || command === "models") {
    const json = rest.length === 1 && rest[0] === "--json";
    if (rest.length !== 0 && !json) return usageFailure(cli, `Check the arguments for ${command}.`, [command]);
    try {
      if (command === "status") printStatus(await codex.cliStatus(), json, cli);
      else if (command === "logout") {
        const configuredApiKey = await codex.cliLogout();
        if (json) out(cli, JSON.stringify({ loggedOut: true, configuredApiKey }));
        else {
          const text = configuredApiKey
            ? "Logged out of the isolated Codex home. An API key remains configured for Windline provider use."
            : "Logged out of the isolated Codex home.";
          out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text);
        }
      } else printModels(await codex.cliModels(), json, cli);
      return 0;
    } catch (error) { return runtimeFailure(cli, error); }
  }
  return usageFailure(cli, `Unknown Codex command "${command}".`, []);
}
