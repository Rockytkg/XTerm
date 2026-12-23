import { computed } from "vue";
import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_EVENT } from "../src/stores/connectionStateMachine.js";
import { applyOpenResponseMetadata } from "../src/stores/workspaceRuntimeSync.js";
import { createWorkspaceSessionRegistry } from "../src/stores/workspaceSessionRegistry.js";

test("an early backend failure is buffered until the stable frontend session is bound", () => {
  const registry = createWorkspaceSessionRegistry();
  const frontendSessionId = "terminal-frontend";
  const backendSessionId = "telnet-backend";

  registry.beginSessionAttempt(frontendSessionId, "connection-1", 1, "open-1");
  assert.deepEqual(
    registry.dispatchBackendConnectionEvent(backendSessionId, "connection-1", {
      type: CONNECTION_EVENT.SESSION_FAILED,
      payload: { detail: "Telnet negotiation failed" },
    }),
    { routing: "buffered" },
  );
  assert.equal(registry.bindBackendSession(frontendSessionId, backendSessionId, 1), true);

  applyOpenResponseMetadata({
    dispatchConnectionEvent: registry.dispatchConnectionEvent,
    response: { status: "connected", sessionId: backendSessionId, capabilities: {} },
    sessionId: frontendSessionId,
    sessionRegistry: registry,
  });

  assert.equal(registry.getBackendSessionId(frontendSessionId), "");
  assert.equal(registry.getConnectionState(frontendSessionId).status, "failed");
});

test("beginning a new attempt resets runtime metadata and retires the old backend session", () => {
  const registry = createWorkspaceSessionRegistry();
  const frontendSessionId = "session-1";

  registry.beginSessionAttempt(frontendSessionId, "connection-1", 1, "open-1");
  registry.bindBackendSession(frontendSessionId, "backend-1", 1);
  registry.setRuntimeMetrics(frontendSessionId, { latencyMs: 12 });

  registry.beginSessionAttempt(frontendSessionId, "connection-1", 2, "open-2");

  assert.equal(registry.getRuntimeMetrics(frontendSessionId), null);
  assert.equal(registry.getBackendSessionId(frontendSessionId), "");
  assert.deepEqual(
    registry.dispatchBackendConnectionEvent("backend-1", "connection-1", {
      type: CONNECTION_EVENT.SESSION_FAILED,
      payload: { detail: "late failure" },
    }),
    { routing: "stale" },
  );
  assert.equal(registry.getConnectionState(frontendSessionId).status, "connecting");
});

test("a backend session cannot bind to a superseded connection attempt", () => {
  const registry = createWorkspaceSessionRegistry();
  const frontendSessionId = "telnet-session";

  registry.beginSessionAttempt(frontendSessionId, "connection-1", 1, "open-1");
  registry.beginSessionAttempt(frontendSessionId, "connection-1", 2, "open-2");

  assert.equal(registry.getFrontendSessionIdForOpenRequest("open-1"), "");
  assert.equal(registry.getFrontendSessionIdForOpenRequest("open-2"), frontendSessionId);
  assert.equal(registry.bindBackendSession(frontendSessionId, "backend-old", 1), false);
  assert.equal(registry.bindBackendSession(frontendSessionId, "backend-current", 2), true);
  assert.equal(registry.getFrontendSessionId("backend-current"), frontendSessionId);
});

test("setActiveSessionChannel clears the channel for null-ish input instead of storing 0", () => {
  const registry = createWorkspaceSessionRegistry();
  const frontendSessionId = "session-1";

  registry.setActiveSessionChannel(frontendSessionId, 7);
  assert.equal(registry.getActiveSessionChannelId(frontendSessionId), 7);

  // 后端 channel id 从 1 起分配；null/"" 经 Number() 会变 0，必须归一化为 null。
  registry.setActiveSessionChannel(frontendSessionId, null);
  assert.equal(registry.getActiveSessionChannelId(frontendSessionId), null);

  registry.setActiveSessionChannel(frontendSessionId, 9);
  registry.setActiveSessionChannel(frontendSessionId, "");
  assert.equal(registry.getActiveSessionChannelId(frontendSessionId), null);
});

test("SSH and Telnet connections can bind multiple independent backend sessions", () => {
  for (const protocol of ["ssh", "telnet"]) {
    const registry = createWorkspaceSessionRegistry();
    const connectionId = `${protocol}-connection`;
    const firstTab = `${protocol}-tab-1`;
    const secondTab = `${protocol}-tab-2`;
    const firstBackend = `${protocol}-backend-1`;
    const secondBackend = `${protocol}-backend-2`;

    registry.beginSessionAttempt(firstTab, connectionId, 1, `${protocol}-open-1`);
    registry.beginSessionAttempt(secondTab, connectionId, 2, `${protocol}-open-2`);
    assert.equal(registry.bindBackendSession(firstTab, firstBackend, 1), true);
    assert.equal(registry.bindBackendSession(secondTab, secondBackend, 2), true);

    assert.equal(registry.getBackendSessionId(firstTab), firstBackend);
    assert.equal(registry.getBackendSessionId(secondTab), secondBackend);
    assert.equal(registry.getFrontendSessionId(firstBackend), firstTab);
    assert.equal(registry.getFrontendSessionId(secondBackend), secondTab);
  }
});

test("early final output survives binding once and stays out of connection metadata", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("tab", "profile", 1, "request");
  const finalOutput = { sessionId: "backend", data: "bye", startOffset: 0, endOffset: 3 };
  registry.dispatchBackendConnectionEvent("backend", "profile", {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { finalOutput },
  });
  registry.bindBackendSession("tab", "backend", 1);
  assert.equal(registry.getConnectionState("tab").finalOutput, undefined);
  assert.equal(registry.takeFinalOutput("tab", "other"), null);
  assert.deepEqual(registry.takeFinalOutput("tab", "backend"), finalOutput);
  assert.equal(registry.takeFinalOutput("tab"), null);
});

test("reconnecting discards unconsumed output from the previous session", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("tab", "profile", 1, "first");
  registry.bindBackendSession("tab", "old", 1);
  registry.dispatchBackendConnectionEvent("old", "profile", {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { finalOutput: { sessionId: "old", data: "bye" } },
  });
  registry.beginSessionAttempt("tab", "profile", 2, "second");
  assert.equal(registry.takeFinalOutput("tab"), null);
});

test("metrics updates invalidate only subscribers to that session's metrics", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("a", "profile", 1, "request");
  let reads = 0;
  const state = computed(() => {
    reads++;
    return registry.getConnectionState("a");
  });
  const metrics = computed(() => registry.getRuntimeMetrics("a"));
  const first = state.value;
  assert.equal(metrics.value, null);
  registry.setRuntimeMetrics("a", { latencyMs: 1 });
  assert.equal(metrics.value.latencyMs, 1);
  registry.setRuntimeMetrics("a", null);
  assert.equal(metrics.value, null);
  registry.beginSessionAttempt("b", "profile", 2, "other");
  assert.equal(state.value, first);
  assert.equal(reads, 1);
  registry.clearConnectionRuntime("a");
  assert.notEqual(state.value, first);
});
