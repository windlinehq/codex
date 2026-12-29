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

Run `windline plugin codex setup` in a terminal. Choose the existing executable, `codex` on `PATH`, or a trusted absolute path. Setup checks the CLI version and can sign in to ChatGPT using the browser or a device code. An existing Windline login is reused. If you already use Codex outside Windline, sign in again with the same account in Windline's isolated profile.

For API access, choose a variable name such as `OPENAI_API_KEY` in the Windline runtime's environment or an existing `secret:<id>:<provider>` reference. Setup saves binary and credential-source changes together after confirmation. With a configured legacy `apiKey`, keep the existing source or remove it explicitly before switching. If setup saves settings for a subscription, run setup again to sign in with those settings.

Use `windline plugin codex status` and `windline plugin codex models` to verify the provider. Run `windline plugin reload codex` if the runtime is running. If you changed a service environment variable, restart the service so it receives the new value. `setup --json` prints guidance for automation. Piped setup prints guidance without prompting. Saving from setup requires a Core version with CLI setup configuration support.

Write this to `$WINDLINE_HOME/config.toml` to enable the native-tool path. Both opt-ins are required for Agent to use native Codex tools. The provider's default sandbox is read-only.

```sh
cat > "$WINDLINE_HOME/config.toml" <<'TOML'
[windline-agent]
allowUnmediatedNativeTools = true

[windline-codex]
codexPath = "codex"
allowNativeTools = true
nativeSandbox = "read-only"
# Example exclusions for a run that can still use shell and planning tools.
disabledTools = ["subagents", "web_search", "clock/sleep"]
TOML
```

### Windline tool names

The adapter groups all Windline tools under the `windline` namespace. Call listed tools such as `windline.read` and `windline.shell` directly. Use `windline.tool_search` and `windline.tool_call` for deferred tools. Search omits tools already listed in the namespace. Agent still uses the original provider and tool names for permissions and approvals.

### Windline tools only

Turn on **Use Windline tools only** to give new requests only Windline tools. It adds a restriction; an operator-set `disableCodexTools` remains in effect if the user setting is cleared. Agent can run without the native permission or opt-in. Direct requests that still ask for native tools are rejected. Agent controls which Windline tools it supplies. To expose only `windline.tool_search` and `windline.tool_call`, enable Agent discovery and defer all eligible tools.

This option uses the bundled model catalog from **codex-cli 0.178.0 or 0.180.0**. The adapter writes a private copy with direct tool calls enabled and removes model-specific built-ins, including `apply_patch`. Only bundled models are available. If the catalog cannot be prepared, the setting remains fail-closed and inference stays blocked until you restore a supported CLI or turn the switch off. Verify the new build with the local Responses test before extending support. This controls tool exposure and does not replace the sandbox.

When Windline supplies tools, the adapter explains their separate permissions and approval checks before the first turn. With **Use Windline tools only** on, it omits the native sandbox notice from the model prompt. Otherwise, it keeps the notice and explains that it applies only to native Codex tools. Neither change grants additional access.

### Built-in tool configuration

On authorized native runs, omitting `disabledTools` or setting it to `[]` makes all supported built-ins eligible. **Existing native-enabled configurations now allow more tools.** To retain the previous exclusions, use `disabledTools = ["shell", "subagents", "web_search", "view_image", "update_plan", "request_user_input"]`. If you also disabled sleep, include `"clock/sleep"`.

| Entry | Effect |
| --- | --- |
| `shell` | Removes `exec_command` and `write_stdin` together. |
| `subagents` | Removes the Codex agent tools together, including spawning, messaging, listing, waiting and stopping agents. |
| `web_search` | Disables hosted search. Enabled runs use Codex's cached search mode. |
| `view_image` | Removes the local image viewer. |
| `update_plan` | Removes plan updates. |
| `request_user_input` | Removes both synchronous and asynchronous questions. |
| `clock/sleep` | Removes the sleep tool. |

Naming any member of a group disables the whole group. For example, `"exec_command"` also disables `write_stdin`. Codex's Code Mode `exec` and `wait` are separate from shell commands and subagent waiting. The adapter rejects unsupported names, including `exec`, `wait`, `send_message_to_user_async` and `apply_patch`.

The adapter applies the tool policy at app-server startup and to new and resumed threads. Changing the live switch routes new requests to a fresh server. Changing the effective tool set starts a fresh thread. Models can expose different subsets. Calls without native opt-in and compaction requests disable all configurable groups. The plugin keeps host hooks, bundled skills and memories isolated regardless of tool settings.

## Runtime configuration

The model catalog includes hidden entries so saved sessions can still resolve them. Windline pickers use the provider’s visibility metadata and prioritize its default model. The Fast toggle uses the service tier advertised by each model, including `priority` on current Codex versions. Switching Fast off explicitly requests the standard tier.

Core stores Codex configuration in `$WINDLINE_HOME/config.toml`. The configuration screen uses the SDK config API and writes committed edits to this file. User-editable fields are marked in the manifest and apply after Save.

- **Disabled native tool groups** adds restrictions for new requests. It cannot re-enable groups disabled by the operator.
- **Use Windline tools only** restricts new requests to Windline tools and bundled models. It cannot remove the operator's `disableCodexTools` restriction.
- **App-server request timeout** sets the default RPC deadline (100 to 600,000 ms, default 60,000).
- **Session cache lifetime** sets the reuse limit from 1 to 365 days, default 30.
- **Handoff history token cap** limits history included in new runs (1,024 to 64,000 tokens, default 16,000).
- **Pause new inference runs** rejects new runs while leaving model discovery and active runs available.

These preferences use separate `user...` keys so they cannot replace operator-owned values. If the operator sets a limit for timeout, cache lifetime, or handoff tokens, the user value can only lower it. User preferences and operator restrictions both live in `config.toml`.

Fields marked live apply after the config edit is committed. Pause and handoff limits apply to new calls immediately. Changes that need a fresh app-server use a new server for new calls; in-flight calls finish on their original server.

Config clients need `config.plugins.windline-codex.read` and `config.plugins.windline-codex.write`. The client only receives explicitly editable public fields; credentials, the Codex executable path, sandbox choice, native tool opt-in, and operator tool restrictions are not exposed for editing.

When enabled, user questions go through `AgentInteraction`. Direct inference callers can supply `requestUserInput` for non-secret questions and `requestApproval` for permission requests. Secret questions remain unanswered.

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

## Mid-turn steering

For session handoffs, inference callers can supply `registerSteer` in the run options. Codex registers a handler after app-server confirms the active turn and clears it when the turn ends or is cancelled. The handler submits non-blank text to that same turn and resolves after app-server acknowledges its turn ID. A rejected submission leaves the active turn in progress if Codex is still running it. One-shot calls do not register steering.

The caller adds acknowledged text to the canonical transcript. After an acknowledged steer or an uncertain response, the next inference turn rebuilds history from the handoff to avoid importing the same steer twice. A definite app-server rejection allows normal thread reuse.

## Windline secret storage

New file-based logins use Windline secrets when available. The native CLI still needs `sessions/codex-home/auth.json` under the plugin data directory during use. Windline restores it with mode 0600 for the operation, saves any refreshed credentials and removes the working copy after the last concurrent call. A crash or failed save can leave the private file behind. Check the file before retrying migration, which imports the local copy if it differs. Native OS keychain entries remain with the CLI.

The plugin prefers `windline-localsecret`. Otherwise it uses the sole active `secret@1` provider. With no provider, new credentials use the existing local storage. A saved reference stays pinned to its provider. If access fails, restore the provider or its permissions and retry.

For `apiKeySecret`, use the full `secret:<id>:<provider>` reference. A raw ID or `secret:<id>` also works with a single provider.

Grant the Core user attached to `plugin:windline-codex` the three permissions below. Set `user` to that user ID. If this principal has no user yet, create a dedicated one and attach it first.

```sh
windline permission grant "$user" secret.plugin.windline-codex.read secret.plugin.windline-codex.write secret.plugin.windline-codex.delete
windline plugin codex migrate-secrets
```

Run the migration with the runtime stopped, then start it again. The command verifies each plugin-managed credential before removing its local value. It is safe to repeat. It leaves environment variables, explicit config and host logins alone.

## Permissions for combined CLI and agent turns

The Agent CLI runs as Core’s `root` user, which already has all permissions. Delegated calls also check the account attached to `plugin:windline-agent`. Manifest declarations do not grant access.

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

In a new home, create a dedicated Agent account once. Skip this step if the principal is already attached.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  bun ../core/bin/windline.ts user create windline-agent-service &&
  bun ../core/bin/windline.ts principal attach plugin:windline-agent windline-agent-service
```

Confirm the binding with `bun ../core/bin/windline.ts principal resolve plugin:windline-agent`. If it points to the intended service account, grant the permissions for this example.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  service="$(bun ../core/bin/windline.ts principal resolve plugin:windline-agent)" &&
  bun ../core/bin/windline.ts permission grant "$service" \
    agent.projects.read agent.projects.write agent.sessions.create 'agent.sessions.*' \
    inference.models.read inference.run inference.providers.windline-codex.run inference.native_tools.use &&
  bun ../core/bin/windline.ts permission check "$service" inference.providers.windline-codex.run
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

Check native tool access with `bun ../core/bin/windline.ts permission check "$service" inference.native_tools.use`. A native run requires `windline-agent.allowUnmediatedNativeTools = true`, `windline-codex.allowNativeTools = true`, and `inference.native_tools.use` for both identities. The provider sandbox defaults to read-only; `workspace-write` is available only as an explicit provider setting.

The adapter sets Codex’s `approvalPolicy = "untrusted"` and `approvalsReviewer = "user"` on new threads, resumed threads, and turns. These app-server settings were verified with codex-cli 0.178.0. Every supported native approval request is sent to `requestApproval`; a positive response approves only that request. Callback metadata always includes `nativeTool` with one of these stable values:

| `metadata.nativeTool` | Codex request | Decision details passed to the callback |
| --- | --- | --- |
| `command` | `item/commandExecution/requestApproval` | Command, working directory, action kind, network approval context, additional permissions, and proposed policy amendments when present. |
| `network` | `item/commandExecution/requestApproval` | Managed network requests that supply a host and protocol in place of a command. |
| `fileChange` | `item/fileChange/requestApproval` | Requested grant root and affected file paths from the matching pending file-change item. |
| `permissions` | `item/permissions/requestApproval` | Requested permission object, including network permission requests. An accepted grant is returned with `scope: "turn"`. |

Metadata also includes the provider, request method, thread, turn, and item identifiers, `approvalScope: "request"`, and structured decision fields. Secret-like fields are omitted and common credential forms in displayed command/context strings are redacted. Codex reason text is displayed to the reviewer but is not copied into metadata. The provider does not save grants or return persistent permission scope. Missing callbacks, malformed requests, declined or timed-out responses, and stale or interrupted turns fail closed. Native tool permission grants and both configuration opt-ins are still required before Codex can make these requests.

Only requests Codex sends to the app-server client can be reviewed. Native actions that Codex permits without a prompt do not reach `requestApproval`, and a disabled native tool group is declined even if Codex unexpectedly asks. Native network access also remains subject to the configured Codex sandbox and permission grant. Ordinary user questions use `requestUserInput`; they are never answered by approval logic, and secret questions remain unanswered. Windline provider tools always go through Agent approval at dispatch.

## Tests

Build the sibling SDK first, then run the Codex plugin tests and typecheck:

```sh
(cd ../core && bun run build:sdk)
bun test
bun run typecheck
```

When a session moves, the adapter passes the new working directory to both `thread/resume` and `turn/start`. A compatible thread keeps its native ID. Incompatible prompts, tool sets or history trigger a fresh thread with imported history.

The combined CLI test runs `plugin codex models`, Agent project/session creation, `session send`, and piped `session resume` in separate Core processes. It checks that Codex resumes the same thread for turn two and uses the read-only sandbox. The integration tests use the sibling `windline-agent`, this plugin, and the committed fake Codex app-server; they do not need Codex login or make paid calls. The optional `test/live.test.ts` case uses a local mock Responses API to check the default model's `additional_tools` exposure, the standard Responses tool roundtrip, and absence of Authorization headers or `skills_instructions` in requests. It makes no real API calls.

## Limitations

Windline tools use Codex app-server's experimental `dynamicTools` support. The built-in exclusions apply only to native Codex tools. Outside Windline-only mode, Codex can expose additional model-specific tools even with all configurable groups disabled. The read-only sandbox limits file changes, and native operations follow Codex's own permission policy. The callback mediates only the three app-server approval methods listed above; unprompted Codex operations cannot be intercepted by this adapter.

The current app-server protocol has no per-turn `maxOutputTokens` option. Requests that set it return `invalid_request` rather than silently ignoring the limit.
