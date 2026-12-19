type ProbeContext = {
  scopes: {
    call(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown>;
  };
  config: {
    list(token: string): Promise<unknown>;
    describe(token: string, plugin: string, draft?: unknown): Promise<unknown>;
    patch(token: string, plugin: string, revision: number, patch: unknown): Promise<unknown>;
    action(token: string, plugin: string, revision: number, id: string, input?: unknown, confirmed?: boolean): Promise<unknown>;
  };
};

let context: ProbeContext | undefined;
const eventEnds: Array<Record<string, unknown>> = [];
let approvalResponder: { delegation: string; approved: boolean } | undefined;

export function bindProbeContext(value: unknown): void {
  context = value as ProbeContext;
}

export function callScope(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown> {
  if (!context) throw new Error("Core probe plugin has not initialized.");
  return context.scopes.call(ref, providerName, method, ...args);
}

export function callConfig(method: "list" | "describe" | "patch" | "action", ...args: unknown[]): Promise<unknown> {
  if (!context) throw new Error("Core probe plugin has not initialized.");
  const operation = context.config[method] as (...values: unknown[]) => Promise<unknown>;
  return Reflect.apply(operation, context.config, args);
}

export function recordEventEnd(value: unknown): void {
  const end = value as Record<string, any>;
  const envelope = end.envelope as Record<string, any>;
  eventEnds.push({
    event: envelope.event,
    data: envelope.data,
    ...(Object.hasOwn(end, "result") ? { result: end.result } : {}),
    ...(Object.hasOwn(end, "runError") ? { runError: end.runError } : {}),
    cancelled: end.cancelled,
  });
}

export function readEventEnds(): Array<Record<string, unknown>> {
  return eventEnds.slice();
}

export function resetEventEnds(): void {
  eventEnds.length = 0;
}

export function setApprovalResponder(delegation: string, approved: boolean): void {
  approvalResponder = { delegation, approved };
}

export async function respondToProbeInteraction(value: unknown): Promise<void> {
  if (!approvalResponder || !context || !value || typeof value !== "object") return;
  const event = value as Record<string, any>;
  await context.scopes.call("agent@1", "windline-agent", "respondToInteraction", event.interactionId, {
    sessionId: event.sessionId,
    runId: event.runId,
    operationRef: event.operationRef,
    approved: approvalResponder.approved,
    delegation: approvalResponder.delegation,
  });
}
