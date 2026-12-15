# @windline/codex

`windline-codex` provides Windline's `inference@1` scope through the Codex CLI app-server. Its app-server process uses an isolated Codex home and keeps a rebuildable thread cache under the plugin data directory.

## Local setup

This checkout expects the sibling repositories at `../core` and `../agent`. Build the SDK before installing the plugins:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

For a local Core home, copy each plugin's manifest and source into a plugin directory and link its installed dependencies. Run these commands from this repository root:

```sh
export WINDLINE_HOME="$(mktemp -d)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-codex"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-codex/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-codex/node_modules"
```

The plugin folders must be directories because Core discovers plugins from `plugins/`. The dependency links let these copied plugin folders use the packages installed in the sibling checkouts.

## Configuration and login

Write this to `$WINDLINE_HOME/config.toml` to enable the native-tool path. The two native-tool settings are opt-ins; keep them unset or `false` to leave native tools disabled. The provider's default sandbox is read-only.

```sh
cat > "$WINDLINE_HOME/config.toml" <<'TOML'
[windline-agent]
allowUnmediatedNativeTools = true

[windline-codex]
codexPath = "codex"
allowNativeTools = true
nativeSandbox = "read-only"
TOML
```

Check the copied manifests and config with Core:

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
```

Use the plugin commands to manage authentication in its isolated Codex home:

```sh
bun ../core/bin/windline.ts plugin codex login
bun ../core/bin/windline.ts plugin codex login --device-code
bun ../core/bin/windline.ts plugin codex status
bun ../core/bin/windline.ts plugin codex logout
bun ../core/bin/windline.ts plugin codex models
```

The browser login command prints the ChatGPT authorization URL and waits for the app-server to report completion. Device-code login prints its verification URL and code. OAuth login is rejected before starting the app-server if `apiKey`, `apiKeyEnv`, or `apiKeySecret` is configured; remove that setting from `[windline-codex]` before using either login form. Both login commands, `status`, `logout`, and `models` use the same isolated `CODEX_HOME` as provider runs; they never read or write the host user's Codex account files. `status` succeeds when the isolated home is signed out. `status --json` and `models --json` print machine-readable output. Invalid command usage exits with code 2; operational failures exit with code 1.

Headless setups can provide `apiKey`, name an environment variable with `apiKeyEnv`, or configure a `secret@1` provider and `apiKeySecret`. Windline resolves the key only when the app-server is first needed and sends it through `account/login/start` using Codex's ephemeral credential store. It does not put the key in the child process environment or Codex config file. `status` identifies this as configuration-managed auth, and `logout` reports that a configured key can be applied again on later provider use. Remove the API key setting to use ChatGPT OAuth as the provider's auth source.

## Permissions for an agent turn

Core checks permissions at call time. Plugin manifest declarations do not grant permissions. For the full `agent@1` to `inference@1` path, grant the session owner:

| Permission | Use |
| --- | --- |
| `agent.projects.write` | Create the project for the session. |
| `agent.sessions.create` | Create the session with a delegated user identity. |
| `inference.run` | Run a model turn. |
| `inference.native_tools.use` | Required only when native tools are enabled for the turn. |
| `inference.models.read` | Required when that user asks the agent to list models. |

Attach `plugin:windline-agent` to a service user with these permissions:

```text
agent.projects.write
agent.sessions.create
inference.models.read
inference.run
inference.providers.windline-codex.run
```

Also grant `inference.native_tools.use` to that service user when native tools are enabled. Core checks the agent principal while the agent checks delegated project and session permissions, and `windline-codex` checks the calling agent principal for model access and provider runs.

The principal that calls `agent@1` also participates in inference permission checks. Attach it to the session owner's user or grant its attached user `inference.run` and, for native turns, `inference.native_tools.use`. Model listing through that caller also requires `inference.models.read`. The end-to-end fixture attaches its caller principal to the session owner and grants the above permissions through Core's host permission API.

After attaching `plugin:windline-agent` to its service user, verify the grants through Core's host permission API. These checks use the same principal identities the plugins see:

```ts
const owner = core.permissions.createUser("agent-session-owner");
const service = core.permissions.createUser("windline-agent-service");
core.permissions.attachPrincipal("plugin:windline-agent", service.id);
core.permissions.attachPrincipal("plugin:agent-caller", owner.id);

const ownerChecks = [
  "agent.projects.write",
  "agent.sessions.create",
  "inference.run",
  "inference.native_tools.use",
];
const agentChecks = [
  "agent.projects.write",
  "agent.sessions.create",
  "inference.models.read",
  "inference.run",
  "inference.providers.windline-codex.run",
  "inference.native_tools.use",
];

for (const permission of ownerChecks) {
  core.permissions.grantUserPermission(owner.id, permission);
  if (!core.permissions.check({ permission, userId: owner.id }).allowed) throw new Error(`Missing ${permission}`);
}
for (const permission of agentChecks) {
  core.permissions.grantUserPermission(service.id, permission);
  if (!core.permissions.check({ permission, principal: "plugin:windline-agent" }).allowed) throw new Error(`Missing ${permission}`);
}
```

The native permission entries are required for the example config above. Add `inference.models.read` to the owner list when the owner uses delegated model listing. If the calling principal is attached to a separate user, give that user `inference.run` and `inference.native_tools.use` too.

Before enabling native tools, verify the relevant `core.permissions.check(...)` calls return `allowed: true` for the owner and the attached `plugin:windline-agent` principal. A native run requires all of these gates: `windline-agent.allowUnmediatedNativeTools = true`, `windline-codex.allowNativeTools = true`, and `inference.native_tools.use` for both the session owner and `plugin:windline-agent`. The provider sandbox defaults to read-only; `workspace-write` is available only as an explicit provider setting.

## Tests

Build the sibling SDK first, then run the Codex plugin tests and typecheck:

```sh
(cd ../core && bun run build:sdk)
bun test
bun run typecheck
```

The integration tests run Core, the sibling `windline-agent`, this plugin, and the committed fake Codex app-server. They cover app-server auth, the plugin commands through Core's CLI, the isolated Codex home, the read-only sandbox, default-deny behavior, and the config and permission gates. They do not need Codex login or make paid calls. The optional `test/live.test.ts` case runs when a Codex CLI is found and is skipped when none is installed. It uses a local mock Responses API to check the default model's `additional_tools` exposure, the standard Responses tool roundtrip, and absence of Authorization headers or `skills_instructions` in requests. It makes no real API calls.

## Limitations

Windline tools are bridged through Codex app-server's experimental `dynamicTools` support. Changing tool definitions starts a fresh Codex thread. The provider reports a conservative superset of native tools observed on the standard Responses model and Codex CLI 0.177.4's default model: `apply_patch`, plus model-dependent `exec`, `wait`, and `send_message_to_user_async` in the `functions` namespace and `clock/sleep`. Windline has not verified that Codex disables these tools, so it reports them as enabled and not disableable. Other CLI versions and models may expose a different set. Native tools require the explicit opt-ins and grants above. `nativeSandbox` restricts execution but does not route native tools through Windline's `tools@1` mediation.

The current app-server protocol has no per-turn `maxOutputTokens` option. Requests that set it return `invalid_request` rather than silently ignoring the limit.
