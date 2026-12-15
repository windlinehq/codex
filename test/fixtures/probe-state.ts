type ProbeContext = {
  scopes: {
    call(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown>;
  };
};

let context: ProbeContext | undefined;

export function bindProbeContext(value: unknown): void {
  context = value as ProbeContext;
}

export function callScope(ref: string, providerName: string, method: string, ...args: unknown[]): Promise<unknown> {
  if (!context) throw new Error("Core probe plugin has not initialized.");
  return context.scopes.call(ref, providerName, method, ...args);
}
