import { afterEach, describe, expect, it } from "bun:test";
import { createAgentHarness, grantUser, waitFor, type AgentHarness } from "./fixtures/agent-harness.js";

const active: AgentHarness[] = [];

afterEach(async () => {
  for (const harness of active.splice(0)) await harness.dispose();
});

function start(options: Parameters<typeof createAgentHarness>[0] = {}) {
  return createAgentHarness(options).then((harness) => {
    active.push(harness);
    return harness;
  });
}

function provision(harness: AgentHarness, options: { ownerNative?: boolean; agentNative?: boolean } = {}) {
  const owner = harness.core.permissions.createUser("agent-e2e-owner");
  const service = harness.core.permissions.createUser("windline-agent-service");
  const ownerGrants = [
    "agent.projects.write",
    "agent.sessions.create",
    "inference.run",
  ];
  const agentPrincipalGrants = [
    "agent.projects.write",
    "agent.sessions.create",
    "inference.models.read",
    "inference.run",
    "inference.providers.windline-codex.run",
  ];
  grantUser(harness.core, owner.id, [
    ...ownerGrants,
    ...(options.ownerNative ? ["inference.native_tools.use"] : []),
  ]);
  grantUser(harness.core, service.id, [
    ...agentPrincipalGrants,
    ...(options.agentNative ? ["inference.native_tools.use"] : []),
  ]);
  harness.core.permissions.attachPrincipal("plugin:test-probe", owner.id);
  harness.core.permissions.attachPrincipal("plugin:windline-agent", service.id);

  return {
    ownerId: owner.id,
    delegation: harness.createDelegation(owner.id, ["agent.projects.write", "agent.sessions.create"]),
  };
}

async function runTurn(
  harness: AgentHarness,
  access: ReturnType<typeof provision>,
  model: { provider: string; model: string; fast?: boolean } = { provider: "windline-codex", model: "gpt-5.2" },
  approvalMode?: "bypass" | "restricted",
) {
  const project = await harness.callAgent("createProject", {
    name: "Codex end-to-end fixture",
    workspaceDir: harness.home,
    delegation: access.delegation,
  });
  const session = await harness.callAgent("createSession", {
    projectId: project.id,
    approvalMode,
    model,
    delegation: access.delegation,
  });
  const submitted = await harness.callAgent("sendMessage", {
    sessionId: session.id,
    parts: [{ type: "text", text: "Reply with the fixture answer." }],
    delegation: access.delegation,
  });
  const run = await waitFor(
    () => harness.callAgent("getRun", submitted.runId, { delegation: access.delegation }),
    (value) => value.status === "completed" || value.status === "failed" || value.status === "cancelled",
  );
  const messages = await harness.callAgent("getSessionMessages", session.id, { delegation: access.delegation });
  return { run, messages };
}

async function expectNoProviderTurn(harness: AgentHarness): Promise<void> {
  expect(await harness.requests("thread/start")).toHaveLength(0);
  expect(await harness.requests("turn/start")).toHaveLength(0);
}

describe("windline-agent to windline-codex path", () => {
  it("records steering before an answer that arrives ahead of its acknowledgement", async () => {
    const harness = await start({
      scenario: { turns: [{ finishOnSteer: true, completeBeforeSteerReply: true }] },
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const { delegation } = provision(harness, { ownerNative: true, agentNative: true });
    const project = await harness.callAgent("createProject", {
      name: "Steering", workspaceDir: harness.home, delegation,
    });
    const session = await harness.callAgent("createSession", {
      projectId: project.id, model: { provider: "windline-codex", model: "gpt-5.2" }, delegation,
    });
    const { runId } = await harness.callAgent("sendMessage", {
      sessionId: session.id, parts: [{ type: "text", text: "start" }], delegation,
    });
    await waitFor(() => harness.callAgent("getSessionState", session.id, { delegation }),
      state => state.activeRunId === runId && state.canSteer);
    const { messageId } = await harness.callAgent("steerRun", session.id, runId, { text: "adjust", delegation });
    await waitFor(() => harness.callAgent("getRun", runId, { delegation }), run => run.status === "completed");
    const messages = await harness.callAgent("getSessionMessages", session.id, { delegation });
    expect(messages).toMatchObject([
      { role: "user", runId },
      { role: "user", runId, id: messageId, steer: true },
      { role: "assistant", runId, parts: [{ type: "text", text: "fixture steered response: adjust" }] },
    ]);
    expect(await harness.requests("turn/start")).toHaveLength(1);
    expect(await harness.requests("turn/steer")).toHaveLength(1);
    expect(await harness.requests("turn/interrupt")).toHaveLength(0);
  });

  it("routes a native command approval through AgentInteraction and accepts it for one turn", async () => {
    const harness = await start({
      scenario: {
        turns: [{ approval: { params: { command: "sh -c 'echo fixture'", cwd: "/workspace", reason: "fixture request" } } }],
      },
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const access = provision(harness, { ownerNative: true, agentNative: true });
    await harness.setApprovalResponder(access.delegation, true);

    const { run } = await runTurn(harness, access);
    expect(run).toMatchObject({ status: "completed", outcome: "completed" });

    const log = await harness.readLog();
    const approval = log.find((entry) => entry.direction === "server" && entry.message.method === "item/commandExecution/requestApproval");
    const reply = log.find((entry) => entry.direction === "client" && entry.message.id === approval?.message.id);
    expect(reply?.message.result).toEqual({ decision: "accept" });
    const turnStart = (await harness.requests("turn/start"))[0];
    expect(turnStart?.params).toMatchObject({ approvalPolicy: "untrusted" });
    const serializedLog = JSON.stringify(log);
    expect(serializedLog).not.toContain(access.delegation);
  });

  for (const mode of ["bypass", "restricted"] as const) {
    it(`keeps Codex in user review and lets Agent answer in ${mode} mode`, async () => {
      const harness = await start({
        scenario: { turns: [{ approval: { params: { command: "pwd", cwd: "/workspace" } } }] },
        agentConfig: { allowUnmediatedNativeTools: true },
        codexConfig: { allowNativeTools: true },
      });
      const access = provision(harness, { ownerNative: true, agentNative: true });
      // The interactive responder would make the opposite decision.
      await harness.setApprovalResponder(access.delegation, mode !== "bypass");
      const { run } = await runTurn(harness, access, undefined, mode);
      expect(run.status).toBe("completed");
      const log = await harness.readLog();
      const reply = log.find(entry => entry.direction === "server-result" && entry.message.kind === "approval");
      expect(reply?.message.result).toEqual({ decision: mode === "bypass" ? "accept" : "decline" });
      expect((await harness.requests("turn/start"))[0]?.params).toMatchObject({
        approvalPolicy: "untrusted", approvalsReviewer: "user",
      });
    });
  }

  it("routes a declined native approval back to Codex as a denial", async () => {
    const harness = await start({
      scenario: { turns: [{ approval: { params: { command: "sh -c 'echo fixture'", cwd: "/workspace", reason: "fixture request" } } }] },
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const access = provision(harness, { ownerNative: true, agentNative: true });
    await harness.setApprovalResponder(access.delegation, false);

    await runTurn(harness, access);
    const log = await harness.readLog();
    const approval = log.find((entry) => entry.direction === "server" && entry.message.method === "item/commandExecution/requestApproval");
    const reply = log.find((entry) => entry.direction === "client" && entry.message.id === approval?.message.id);
    expect(reply?.message.result).toEqual({ decision: "decline" });
  });

  it("runs a session turn through Core and the fake app-server with both native opt-ins", async () => {
    const harness = await start({
      scenario: { turns: [{ textDeltas: ["agent result from fake Codex"] }] },
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const access = provision(harness, { ownerNative: true, agentNative: true });

    expect(harness.core.providers("agent@1")).toContain("windline-agent");
    expect(harness.core.providers("inference@1")).toContain("windline-codex");

    const { run, messages } = await runTurn(harness, access);
    expect(run).toMatchObject({ status: "completed", outcome: "completed" });
    expect(messages.filter((message: { role: string }) => message.role === "assistant").at(-1).parts)
      .toContainEqual({ type: "text", text: "agent result from fake Codex" });

    const log = await harness.readLog();
    const launch = log.find((entry) => entry.direction === "meta")?.message;
    expect(launch).toMatchObject({ type: "start", codexHome: harness.codexHome });
    const threadStart = (await harness.requests("thread/start"))[0];
    const turnStart = (await harness.requests("turn/start"))[0];
    expect(threadStart?.params).toMatchObject({ sandbox: "read-only" });
    expect(turnStart?.params).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
  });

  it("forwards Fast mode from an Agent model reference to an eligible Codex model", async () => {
    const harness = await start({
      scenario: {
        models: [{ id: "gpt-5.2", serviceTiers: [{ id: "priority", name: "Fast" }] }],
        turns: [{ textDeltas: ["fast answer"] }, { textDeltas: ["standard answer"] }],
      },
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const access = provision(harness, { ownerNative: true, agentNative: true });

    const { run } = await runTurn(harness, access, {
      provider: "windline-codex",
      model: "gpt-5.2",
      fast: true,
    });

    expect(run).toMatchObject({ status: "completed", outcome: "completed" });
    const standard = await runTurn(harness, access, { provider: "windline-codex", model: "gpt-5.2", fast: false });
    expect(standard.run.status).toBe("completed");
    const turns = await harness.requests("turn/start");
    expect(turns[0]?.params).toMatchObject({ serviceTierForTurn: "priority" });
    expect(turns[1]?.params).toMatchObject({ serviceTierForTurn: "default" });
  });

  it("fails closed with the default native-tool config", async () => {
    const harness = await start();
    const access = provision(harness, { ownerNative: true, agentNative: true });

    const { run } = await runTurn(harness, access);
    expect(run).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    await expectNoProviderTurn(harness);
  });

  it("requires the session owner's native-tools grant when both config opt-ins are set", async () => {
    const harness = await start({
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true, nativeSandbox: "read-only" },
    });
    const access = provision(harness, { ownerNative: false, agentNative: true });

    const { run } = await runTurn(harness, access);
    expect(run).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    await expectNoProviderTurn(harness);
  });

  it("requires the provider config opt-in and the agent principal's native-tools grant", async () => {
    const providerDisabled = await start({ agentConfig: { allowUnmediatedNativeTools: true } });
    const completeAccess = provision(providerDisabled, { ownerNative: true, agentNative: true });
    const deniedByConfig = await runTurn(providerDisabled, completeAccess);
    expect(deniedByConfig.run).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    await expectNoProviderTurn(providerDisabled);

    const principalDenied = await start({
      agentConfig: { allowUnmediatedNativeTools: true },
      codexConfig: { allowNativeTools: true },
    });
    const missingAgentGrant = provision(principalDenied, { ownerNative: true, agentNative: false });
    const deniedByPrincipal = await runTurn(principalDenied, missingAgentGrant);
    expect(deniedByPrincipal.run).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    await expectNoProviderTurn(principalDenied);
  });
});
