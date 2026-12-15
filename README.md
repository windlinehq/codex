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

## Permissions for combined CLI and agent turns

Core checks permissions at call time; plugin manifest declarations do not grant them. The Agent CLI runs as Core's `root` user, which owns projects and sessions created by the CLI. Grant that user:

| Permission | Use |
| --- | --- |
| `agent.projects.read` | Find projects for session creation and project listing. |
| `agent.projects.write` | Create or change projects. |
| `agent.sessions.create` | Create sessions with a delegated user identity. |
| `agent.sessions.*` | Read and write the CLI user's sessions, including send and resume. |
| `inference.models.read` | List models through the provider. |
| `inference.run` | Run a model turn. |
| `inference.providers.windline-codex.run` | Run the Codex provider. |
| `inference.native_tools.use` | Required when native tools are enabled for the turn. |

Attach `plugin:windline-agent` to a service user and grant it these permissions for the commands below:

```text
agent.projects.read
agent.projects.write
agent.sessions.create
agent.sessions.*
inference.models.read
inference.run
inference.providers.windline-codex.run
inference.native_tools.use
```

The `agent.projects.read` and `agent.sessions.*` grants support the Agent CLI's project lookup and session send/resume paths. `inference.native_tools.use` is needed on both the `root` user and service user when native tools are enabled. The provider config below keeps native execution read-only.

From this checkout, after copying the plugins and writing `config.toml`, grant the CLI owner and service principal through Core's host API:

```sh
bun - <<'TS'
import { startCore } from "@windline/core";

const home = process.env.WINDLINE_HOME;
if (!home) throw new Error("Set WINDLINE_HOME before granting plugin permissions.");
const core = await startCore({ home });
try {
  const serviceId = "windline-agent-service";
  const service = core.permissions.getUser(serviceId) ?? core.permissions.createUser(serviceId);
  if (core.permissions.resolvePrincipal("plugin:windline-agent") !== service.id) {
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
  }

  const serviceGrants = [
    "agent.projects.read",
    "agent.projects.write",
    "agent.sessions.create",
    "agent.sessions.*",
    "inference.models.read",
    "inference.run",
    "inference.providers.windline-codex.run",
    "inference.native_tools.use",
  ];
  const ownerGrants = [
    "agent.projects.read",
    "agent.projects.write",
    "agent.sessions.create",
    "agent.sessions.*",
    "inference.models.read",
    "inference.run",
    "inference.providers.windline-codex.run",
    "inference.native_tools.use",
  ];
  for (const permission of serviceGrants) core.permissions.grantUserPermission(service.id, permission);
  for (const permission of ownerGrants) core.permissions.grantUserPermission("root", permission);
} finally {
  await core.stop();
}
TS
```

Run the combined CLI flow from this checkout after authenticating the isolated Codex home or configuring an API key:

```sh
bun ../core/bin/windline.ts plugin codex models
bun ../core/bin/windline.ts plugin agent project create --name demo --workspace "$PWD" --provider windline-codex --model gpt-5.2 --json
# Use the project ID returned above.
bun ../core/bin/windline.ts plugin agent session create --project PROJECT_ID --title "CLI conversation" --json
# Use the session ID returned above.
bun ../core/bin/windline.ts plugin agent session send SESSION_ID "Summarize this workspace"
bun ../core/bin/windline.ts plugin agent session resume SESSION_ID <<'EOF'
Continue from the previous answer.
EOF
```

Before enabling native tools, verify the relevant `core.permissions.check(...)` calls return `allowed: true` for the `root` user and `plugin:windline-agent`. A native run requires `windline-agent.allowUnmediatedNativeTools = true`, `windline-codex.allowNativeTools = true`, and `inference.native_tools.use` for both identities. The provider sandbox defaults to read-only; `workspace-write` is available only as an explicit provider setting.

## Tests

Build the sibling SDK first, then run the Codex plugin tests and typecheck:

```sh
(cd ../core && bun run build:sdk)
bun test
bun run typecheck
```

The combined CLI test runs `plugin codex models`, Agent project/session creation, `session send`, and piped `session resume` in separate Core processes. It checks that Codex resumes the same thread for turn two and uses the read-only sandbox. The integration tests use the sibling `windline-agent`, this plugin, and the committed fake Codex app-server; they do not need Codex login or make paid calls. The optional `test/live.test.ts` case uses a local mock Responses API to check the default model's `additional_tools` exposure, the standard Responses tool roundtrip, and absence of Authorization headers or `skills_instructions` in requests. It makes no real API calls.

## Limitations

Windline tools are bridged through Codex app-server's experimental `dynamicTools` support. Changing tool definitions starts a fresh Codex thread. The provider reports a conservative superset of native tools observed on the standard Responses model and Codex CLI 0.177.4's default model: `apply_patch`, plus model-dependent `exec`, `wait`, and `send_message_to_user_async` in the `functions` namespace and `clock/sleep`. Windline has not verified that Codex disables these tools, so it reports them as enabled and not disableable. Other CLI versions and models may expose a different set. Native tools require the explicit opt-ins and grants above. `nativeSandbox` restricts execution but does not route native tools through Windline's `tools@1` mediation.

The current app-server protocol has no per-turn `maxOutputTokens` option. Requests that set it return `invalid_request` rather than silently ignoring the limit.
