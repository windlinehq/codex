import { describe, expect, it } from "bun:test";
import type { CliPrompts, PluginCliHost } from "@windline/sdk";
import { createPluginCliHost } from "@windline/core";
import { resolveCodexCliArgs } from "../src/cli.js";

function host(select: (message: string, options: readonly { value: string }[]) => string, prompts: Partial<CliPrompts> = {}) {
  const io = { out() {}, err() {} };
  const injected: CliPrompts = {
    async select(message, options) { return select(message, options) as never; },
    async multiselect() { return []; },
    async text() { return ""; },
    async password() { return ""; },
    async confirm() { return false; },
    ...prompts,
  };
  return createPluginCliHost({ interactive: true, io, prompts: injected });
}

describe("Codex interactive CLI", () => {
  it("injects login method prompts and preserves the device-code command", async () => {
    const calls: string[] = [];
    const cli = host((message, options) => {
      calls.push(message);
      const value = calls.length === 1 ? "login" : "device";
      expect(options.map((option) => option.value)).toContain(value);
      return value;
    });
    expect(await resolveCodexCliArgs([], cli)).toEqual(["login", "--device-code"]);
    expect(calls).toHaveLength(2);
  });

  it("returns before login work when the menu is cancelled", async () => {
    const cli = {
      ...host(() => "login"),
      async browseMenu() { return undefined; },
    } as PluginCliHost;
    expect(await resolveCodexCliArgs([], cli)).toBeUndefined();
  });
});
