# @windline/codex

`windline-codex` provides Windline's `inference@1` scope through the Codex CLI app-server. The plugin keeps its Codex home and rebuildable thread cache under its plugin data directory.

The package is private and installs as a Windline plugin by placing this folder in the Windline plugins directory. `codexPath` overrides the executable; it defaults to `codex`. Authentication can use `apiKey`, `apiKeyEnv` (the name of an environment variable), or `apiKeySecret`. Without one of those settings, authenticate the isolated Codex home at `data/windline-codex/sessions/codex-home` using the Codex login flow. The adapter never reads the user's default Codex home and only passes an explicitly configured API key to the child process.

The default sandbox is read-only. Native Codex tools are disabled where the CLI allows it and any native tools that remain are reported in provider capabilities. Running an unmediated native tool requires both `allowNativeTools: true` on the call and an `inference.native_tools.use` permission grant.

The plugin needs explicit grants for `inference.models.read`, `inference.run`, and `inference.providers.windline-codex.run`. Declaring these in the manifest would not grant them.

Windline tools are bridged through Codex app-server's experimental `dynamicTools` support. Changing tool definitions starts a fresh Codex thread. The current app-server protocol has no per-turn `maxOutputTokens` option, so requests that set it return `invalid_request` rather than silently ignoring the limit.
