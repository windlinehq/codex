type ProbeContext = {
  scopes: {
    call(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown>;
  };
};

let context: ProbeContext | undefined;
const eventEnds: Array<Record<string, unknown>> = [];

export function bindProbeContext(value: unknown): void {
  context = value as ProbeContext;
}

export function callScope(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown> {
  if (!context) throw new Error("Core probe plugin has not initialized.");
  return context.scopes.call(ref, providerName, method, ...args);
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
