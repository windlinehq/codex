import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceScopeProvider, PluginContext, SettingInput, SettingsItem, SettingsScopeProvider } from "@windline/sdk";
import plugin from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await plugin.unload();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function findInput(items: SettingsItem[], id: string): SettingInput | undefined {
  for (const item of items) {
    if (item.kind === "input" && item.id === id) return item;
    if (item.kind === "group") {
      const found: SettingInput | undefined = findInput(item.items, id);
      if (found) return found;
    }
  }
  return undefined;
}

function callableSettings(scope: SettingsScopeProvider): SettingsScopeProvider {
  return Object.fromEntries(Object.keys(scope).map((name) => [name, Object.getOwnPropertyDescriptor(scope, name)?.value])) as SettingsScopeProvider;
}

function callableInference(scope: InferenceScopeProvider): InferenceScopeProvider {
  return Object.fromEntries(Object.keys(scope).map((name) => [name, Object.getOwnPropertyDescriptor(scope, name)?.value])) as InferenceScopeProvider;
}

it("persists committed settings on restart and gates only new inference runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-settings-"));
  roots.push(root);
  const codexPath = join(root, "fixture-cli");
  await writeFile(codexPath, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.178.0"; else echo '{"models":[{"slug":"fixture"}]}'; fi
`, { mode: 0o700 });
  const context = {
    name: "windline-codex",
    config: { handoffTokenCap: 24_000, codexPath },
    dataDir: join(root, "plugin-data"),
    permissions: { check: () => ({ allowed: true }) },
    tokens: { verifyDelegation: () => ({ userId: "settings-test-user", permissions: ["settings.providers.*"] }) },
    scopes: { providers: () => [], call: async () => undefined, as: () => undefined },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  await plugin.init(context);

  const call = { caller: "settings-test" };
  const settings = callableSettings(plugin.scopes["settings@1"] as SettingsScopeProvider);
  const inference = callableInference(plugin.scopes["inference@1"] as InferenceScopeProvider);
  const opened = await settings.open(call, { delegation: "settings-proof" });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const inputId = "disableCodexTools";
  expect(findInput(opened.snapshot.items, inputId)).toMatchObject({ mode: "live", type: "boolean", value: false });
  const changed = await settings.change(call, {
    sessionId: opened.snapshot.sessionId, delegation: "settings-proof", revision: opened.snapshot.revision,
    inputId, mode: "live", op: "set", value: true,
  });
  expect(changed.ok).toBe(true);
  if (!changed.ok) return;
  expect(changed.snapshot.dirty).toEqual([]);
  expect(await inference.getCapabilities(call)).toMatchObject({ nativeToolsDisabled: true, unmediatedNativeTools: [] });

  const staged = await settings.change(call, {
    sessionId: opened.snapshot.sessionId,
    delegation: "settings-proof",
    revision: changed.snapshot.revision,
    inputId: "handoffTokenCap",
    mode: "configured",
    op: "set",
    value: 12_288,
  });
  expect(staged.ok).toBe(true);
  if (!staged.ok) return;
  expect(staged.snapshot.dirty).toEqual(["handoffTokenCap"]);

  const saved = await settings.save(call, {
    sessionId: staged.snapshot.sessionId,
    delegation: "settings-proof",
    revision: staged.snapshot.revision,
  });
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  expect(findInput(saved.snapshot.items, "handoffTokenCap")?.value).toBe(12_288);
  expect((await stat(context.dataDir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(context.dataDir, "settings.json"))).mode & 0o777).toBe(0o600);

  await plugin.unload();
  await plugin.init(context);
  const afterRestart = await settings.open(call, { delegation: "settings-proof" });
  expect(afterRestart.ok).toBe(true);
  if (!afterRestart.ok) return;
  expect(findInput(afterRestart.snapshot.items, inputId)?.value).toBe(true);
  expect(findInput(afterRestart.snapshot.items, "handoffTokenCap")?.value).toBe(12_288);

  const cleared = await settings.change(call, {
    sessionId: afterRestart.snapshot.sessionId,
    delegation: "settings-proof",
    revision: afterRestart.snapshot.revision,
    inputId: "handoffTokenCap",
    mode: "configured",
    op: "clear",
  });
  expect(cleared.ok).toBe(true);
  if (!cleared.ok) return;
  const reset = await settings.save(call, {
    sessionId: cleared.snapshot.sessionId,
    delegation: "settings-proof",
    revision: cleared.snapshot.revision,
  });
  expect(reset.ok).toBe(true);
  if (!reset.ok) return;
  expect(findInput(reset.snapshot.items, "handoffTokenCap")?.value).toBe(24_000);

  const disabled = await settings.change(call, {
    sessionId: reset.snapshot.sessionId,
    delegation: "settings-proof",
    revision: reset.snapshot.revision,
    inputId: "enabled",
    mode: "live",
    op: "set",
    value: false,
  });
  expect(disabled.ok).toBe(true);
  await plugin.unload();
  await plugin.init(context);
  const afterLiveRestart = await settings.open(call, { delegation: "settings-proof" });
  expect(afterLiveRestart.ok).toBe(true);
  if (!afterLiveRestart.ok) return;
  expect(findInput(afterLiveRestart.snapshot.items, "enabled")?.value).toBe(false);
  expect(await inference.getCapabilities(call)).toMatchObject({ provider: "windline-codex" });
  const result = await inference.run(call, {
    model: "gpt-5.2",
    messages: [{ id: "settings-input", role: "user", parts: [{ type: "text", text: "hello" }] }],
  });
  expect(result.reason).toBe("error");
  expect(result.error?.code).toBe("provider_unavailable");
  const enabledReset = await settings.change(call, {
    sessionId: afterLiveRestart.snapshot.sessionId,
    delegation: "settings-proof",
    revision: afterLiveRestart.snapshot.revision,
    inputId: "enabled",
    mode: "live",
    op: "clear",
  });
  expect(enabledReset.ok).toBe(true);
  if (!enabledReset.ok) return;
  expect(findInput(enabledReset.snapshot.items, "enabled")?.value).toBe(true);
  await writeFile(codexPath, "#!/bin/sh\necho codex-cli 0.0.0\n");
  await plugin.unload();
  await plugin.init(context);
  const blocked = await inference.getCapabilities(call);
  expect(blocked.runBlockedReason).toContain("has not been verified");
  expect(blocked.nativeToolsDisabled).toBe(true);
  const recovery = await settings.open(call, { delegation: "settings-proof" });
  expect(recovery.ok).toBe(true);
  if (!recovery.ok) return;
  const restoredTools = await settings.change(call, {
    sessionId: recovery.snapshot.sessionId, delegation: "settings-proof", revision: recovery.snapshot.revision,
    inputId, mode: "live", op: "clear",
  });
  expect(restoredTools.ok).toBe(true);
  if (!restoredTools.ok) return;
  expect(findInput(restoredTools.snapshot.items, inputId)?.value).toBe(false);
  const normal = await inference.getCapabilities(call);
  expect(normal.nativeToolsDisabled).toBe(false);
  const invalid = await settings.change(call, {
    sessionId: restoredTools.snapshot.sessionId, delegation: "settings-proof", revision: restoredTools.snapshot.revision,
    inputId, mode: "live", op: "set", value: true,
  });
  expect(invalid).toMatchObject({ ok: false, code: "INVALID" });
  expect((await inference.getCapabilities(call)).nativeToolsDisabled).toBe(false);
  await plugin.unload();
  await plugin.init(context);
  expect((await inference.getCapabilities(call)).nativeToolsDisabled).toBe(false);
});

it("saves server settings together and respects tools excluded at startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-codex-settings-"));
  roots.push(root);
  const context = {
    name: "windline-codex",
    config: { allowNativeTools: true, disabledTools: ["write_stdin"], interactionTimeoutMs: 4000 },
    dataDir: join(root, "data"),
    permissions: { check: () => ({ allowed: true }) },
    tokens: { verifyDelegation: () => ({ userId: "settings-test-user", permissions: ["settings.providers.*"] }) },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  await plugin.init(context);
  const call = { caller: "settings-test" };
  const delegation = "settings-proof";
  const settings = callableSettings(plugin.scopes["settings@1"]);
  const inference = callableInference(plugin.scopes["inference@1"]);
  const opened = await settings.open(call, { delegation });
  if (!opened.ok) throw new Error(opened.code);
  let { snapshot } = opened;
  expect(findInput(snapshot.items, "native.shell")).toMatchObject({ disabled: true, value: false });
  const search = async () => (await inference.getCapabilities(call)).unmediatedNativeTools
    ?.find(tool => tool.name === "web_search")?.enabledByDefault;
  const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, delegation });
  for (const [inputId, value] of Object.entries({
    "native.web_search": false, sessionCacheTtlDays: 7, interactionTimeoutMs: 2500, handoffTokenCap: 8192,
  })) {
    const changed = await settings.change(call, { ...proof(), inputId, mode: "configured", op: "set", value });
    if (!changed.ok) throw new Error(changed.code);
    snapshot = changed.snapshot;
  }
  expect(await search()).toBe(true);
  const saved = await settings.save(call, proof());
  if (!saved.ok) throw new Error(saved.code);
  expect(await search()).toBe(false);
  await plugin.unload();
  await plugin.init(context);
  const reopened = await settings.open(call, { delegation });
  if (!reopened.ok) throw new Error(reopened.code);
  snapshot = reopened.snapshot;
  expect(await search()).toBe(false);
  expect(findInput(snapshot.items, "sessionCacheTtlDays")?.value).toBe(7);
  expect(findInput(snapshot.items, "handoffTokenCap")?.value).toBe(8192);
  expect(findInput(snapshot.items, "interactionTimeoutMs")).toMatchObject({ default: 4000, value: 2500 });
  const cleared = await settings.change(call, { ...proof(), inputId: "native.web_search", mode: "configured", op: "clear" });
  if (!cleared.ok) throw new Error(cleared.code);
  snapshot = cleared.snapshot;
  expect((await settings.save(call, proof())).ok).toBe(true);
  expect(await search()).toBe(true);
});
