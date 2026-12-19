import type { InferenceToolResult, NativeToolInfo } from "@windline/sdk";

const NATIVE_TOOLS: NativeToolInfo[] = [
  {
    name: "apply_patch",
    description: "Observed on the standard Responses model. Windline does not verify that Codex disables it.",
    canDisable: false,
    enabledByDefault: true,
  },
  {
    name: "exec",
    description: "Observed under the functions namespace in the installed Codex CLI default model's additional_tools. Model-dependent; disabling is unverified.",
    canDisable: false,
    enabledByDefault: true,
  },
  {
    name: "wait",
    description: "Observed under the functions namespace in the installed Codex CLI default model's additional_tools. Model-dependent; disabling is unverified.",
    canDisable: false,
    enabledByDefault: true,
  },
  {
    name: "send_message_to_user_async",
    description: "Observed under the functions namespace in the installed Codex CLI default model's additional_tools. Model-dependent; disabling is unverified.",
    canDisable: false,
    enabledByDefault: true,
  },
];

const TOOL_GROUPS = {
  shell: ["exec_command", "write_stdin"],
  subagents: [
    "spawn_agent", "send_input", "wait_agent", "resume_agent", "close_agent", "list_agent_models",
    "followup_task", "interrupt_agent", "list_agents", "send_message",
  ],
  web_search: ["web_search"],
  view_image: ["view_image"],
  update_plan: ["update_plan"],
  request_user_input: ["request_user_input", "request_user_input_async"],
  "clock/sleep": ["clock/sleep"],
} as const;

type Group = keyof typeof TOOL_GROUPS;
export const groups = Object.keys(TOOL_GROUPS) as Group[];
export const toolLabels: Record<Group, string> = {
  shell: "Shell commands and stdin",
  subagents: "Subagents",
  web_search: "Web search",
  view_image: "View images",
  update_plan: "Update plans",
  request_user_input: "Ask the user",
  "clock/sleep": "Sleep",
};

export function disabledToolGroups(names: readonly string[] = []): Set<Group> {
  const disabled = new Set<Group>();
  if (!Array.isArray(names)) throw new TypeError("disabledTools must be an array.");
  for (const name of names) {
    const group = groups.find((key) => key === name || TOOL_GROUPS[key].some((tool) => tool === name));
    if (!group) throw new TypeError(`Unsupported Codex disabledTools entry: ${name}`);
    disabled.add(group);
  }
  return disabled;
}

/** Use the same settings in the isolated profile and per-thread app-server overrides. */
export function nativeToolSettings(disabled: ReadonlySet<Group>, allowNative: boolean) {
  const enabled = (group: Group) => allowNative && !disabled.has(group);
  return {
    "features.shell_tool": enabled("shell"),
    "features.view_image": enabled("view_image"),
    "web_search": enabled("web_search") ? "cached" : "disabled",
    "tools.update_plan.enabled": enabled("update_plan"),
    "tools.experimental_request_user_input.enabled": enabled("request_user_input"),
    "features.default_mode_request_user_input": enabled("request_user_input"),
    "agents.enabled": enabled("subagents"),
    // Codex's v2 feature can override agents.enabled even when false.
    ...(!enabled("subagents") ? { "features.multi_agent_v2": false } : {}),
    "features.sleep_tool": enabled("clock/sleep"),
  };
}

const ERROR_STATUSES = new Set(["failed", "error", "declined", "rejected"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "interrupted"]);
const TOOL_ERROR_CODES = new Set([
  "TOOL_NOT_FOUND",
  "TOOL_INVALID_INPUT",
  "TOOL_INVALID_OUTPUT",
  "TOOL_RUN_CANCELLED",
  "TOOL_PERMISSION_DENIED",
  "TOOL_TIMEOUT",
  "TOOL_ABORTED",
  "TOOL_EXECUTION_ERROR",
  "TOOL_PROVIDER_UNLOADED",
  "TOOL_PROVIDER_KIA",
  "TOOL_PROVIDER_MIA",
  "TOOL_OUTCOME_UNKNOWN",
]);

/** Returns a conservative superset of native tools observed in Codex requests. */
export function nativeToolCapabilities(disabled: ReadonlySet<Group> = new Set(), allowNative = true): NativeToolInfo[] {
  return [
    ...NATIVE_TOOLS.map((tool) => ({ ...tool })),
    ...groups.flatMap((group) => TOOL_GROUPS[group].map((name) => ({
      name,
      canDisable: true,
      enabledByDefault: allowNative && !disabled.has(group),
      description: TOOL_GROUPS[group].length > 1
        ? `Shares the ${group} switch with ${TOOL_GROUPS[group].filter((other) => other !== name).join(", ")}.`
        : `Disable the ${group} group with windline-codex.userDisabledTools or the operator's disabledTools configuration.`,
    }))),
  ];
}

/** Converts completed Codex v2 turn items to Windline's shared tool result shape. */
export function nativeToolResult(item: Record<string, unknown>): InferenceToolResult {
  const content: InferenceToolResult["content"] = [];
  const status = stringValue(item.status)?.toLowerCase();
  const result = isObject(item.result) ? item.result : undefined;

  switch (item.type) {
    case "commandExecution":
      appendCommandResult(content, item);
      break;
    case "fileChange":
      appendFileChanges(content, item);
      break;
    case "mcpToolCall":
      appendMcpResult(content, item, result);
      break;
    case "dynamicToolCall":
      appendDynamicToolResult(content, item);
      break;
    default:
      appendGenericResult(content, item, result);
  }

  const errorCode = typeof item.errorCode === "string" && TOOL_ERROR_CODES.has(item.errorCode)
    ? item.errorCode as InferenceToolResult["errorCode"]
    : undefined;
  const cancelled = item.cancelled === true || (status !== undefined && CANCELLED_STATUSES.has(status)) || errorCode === "TOOL_RUN_CANCELLED";
  const failed = item.isError === true || item.success === false || errorCode !== undefined && errorCode !== "TOOL_RUN_CANCELLED" ||
    status !== undefined && ERROR_STATUSES.has(status) ||
    (item.type === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0) ||
    (result?.isError === true) ||
    hasError(item.error);

  return {
    content,
    ...(failed ? { isError: true } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  };
}

function appendCommandResult(content: InferenceToolResult["content"], item: Record<string, unknown>): void {
  const aggregate = stringValue(item.aggregatedOutput);
  const output = aggregate ?? [item.stdout, item.stderr].flatMap((value) => typeof value === "string" && value ? [value] : []).join("\n");
  if (output) content.push({ type: "text", text: output });
  else if (typeof item.command === "string") content.push({ type: "text", text: `Command: ${item.command}` });

  const details: string[] = [];
  if (typeof item.exitCode === "number") details.push(`Exit code: ${item.exitCode}`);
  if (typeof item.status === "string") details.push(`Status: ${item.status}`);
  if (details.length) content.push({ type: "text", text: details.join("\n") });
  appendErrorMessage(content, item.error);
}

function appendFileChanges(content: InferenceToolResult["content"], item: Record<string, unknown>): void {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  for (const change of changes) {
    if (!isObject(change)) {
      content.push({ type: "text", text: stringify(change) });
      continue;
    }
    const path = stringValue(change.path) ?? "unknown path";
    const kind = typeof change.kind === "string" ? change.kind : isObject(change.kind) ? stringify(change.kind) : "change";
    const diff = stringValue(change.diff);
    content.push({ type: "text", text: `${kind}: ${path}${diff ? `\n${diff}` : ""}` });
  }
  if (typeof item.status === "string") content.push({ type: "text", text: `Status: ${item.status}` });
  appendErrorMessage(content, item.error);
}

function appendMcpResult(
  content: InferenceToolResult["content"],
  item: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
): void {
  if (result && Array.isArray(result.content)) {
    for (const part of result.content) appendMcpContentPart(content, part);
  }
  if (result && result.structuredContent !== undefined && result.structuredContent !== null) {
    content.push({ type: "text", text: `Structured content:\n${stringify(result.structuredContent)}` });
  }
  if (typeof item.status === "string") content.push({ type: "text", text: `Status: ${item.status}` });
  appendErrorMessage(content, item.error);
}

function appendMcpContentPart(content: InferenceToolResult["content"], value: unknown): void {
  if (!isObject(value)) {
    content.push({ type: "text", text: stringify(value) });
    return;
  }
  if (value.type === "text" && typeof value.text === "string") {
    content.push({ type: "text", text: value.text });
    return;
  }
  if (value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string") {
    content.push({ type: "image", data: value.data, mimeType: value.mimeType });
    return;
  }
  if (value.type === "resource" && isObject(value.resource)) {
    const resource = value.resource;
    content.push({
      type: "resource",
      uri: stringValue(resource.uri) ?? "urn:codex:mcp-resource",
      ...(typeof resource.text === "string" ? { text: resource.text } : {}),
      ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
    });
    return;
  }
  if (value.type === "resource_link" && typeof value.uri === "string") {
    content.push({
      type: "resource",
      uri: value.uri,
      ...(typeof value.name === "string" ? { text: value.name } : {}),
      ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
    });
    return;
  }
  content.push({ type: "text", text: stringify(value) });
}

function appendDynamicToolResult(content: InferenceToolResult["content"], item: Record<string, unknown>): void {
  if (Array.isArray(item.contentItems)) {
    for (const part of item.contentItems) {
      if (!isObject(part)) continue;
      if (part.type === "inputText" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part.type === "inputImage" && typeof part.imageUrl === "string") {
        content.push({ type: "text", text: `Image result: ${part.imageUrl}` });
      } else {
        content.push({ type: "text", text: stringify(part) });
      }
    }
  }
  if (item.success === false) appendErrorMessage(content, item.error ?? "Dynamic tool call failed.");
  if (typeof item.status === "string") content.push({ type: "text", text: `Status: ${item.status}` });
}

function appendGenericResult(
  content: InferenceToolResult["content"],
  item: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
): void {
  const output = [item.output, item.stdout, item.stderr, item.text, item.result]
    .find((value) => typeof value === "string");
  if (typeof output === "string" && output) content.push({ type: "text", text: output });
  else if (typeof item.changes === "string") content.push({ type: "text", text: item.changes });
  else if (Array.isArray(item.changes)) appendFileChanges(content, item);
  else if (result && Array.isArray(result.content)) {
    for (const part of result.content) appendMcpContentPart(content, part);
  }

  if (typeof item.status === "string") content.push({ type: "text", text: `Status: ${item.status}` });
  appendErrorMessage(content, item.error);
  if (!content.length) {
    const summary = { ...item };
    delete summary.id;
    delete summary.type;
    content.push({ type: "text", text: Object.keys(summary).length ? stringify(summary) : "Native tool completed." });
  }
}

function appendErrorMessage(content: InferenceToolResult["content"], value: unknown): void {
  if (typeof value === "string" && value) {
    content.push({ type: "text", text: `Error: ${value}` });
  } else if (isObject(value) && typeof value.message === "string" && value.message) {
    content.push({ type: "text", text: `Error: ${value.message}` });
  }
}

function hasError(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 || isObject(value) && typeof value.message === "string";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringify(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); }
  catch { return String(value); }
}
