import { computed } from "vue";
import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_EVENT } from "../src/stores/connectionStateMachine.ts";
import { createWorkspaceSessionRegistry } from "../src/stores/workspaceSessionRegistry.ts";
import type { SessionChannelLease } from "../src/stores/connectionTypes.ts";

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

  registry.applyOpenResponse(frontendSessionId, {
    status: "connected",
    sessionId: backendSessionId,
    capabilities: { metrics: true },
    vncBridge: { port: 1234 },
  });

  assert.equal(registry.getBackendSessionId(frontendSessionId), "");
  assert.equal(registry.getConnectionState(frontendSessionId).status, "failed");
  assert.equal(registry.getVncBridge(frontendSessionId), null);
  assert.equal(registry.getCapabilities(frontendSessionId).metrics, false);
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

test("late panel cleanup cannot clear another lease or recreate a closed tab", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("tab", "profile", 1, "request");
  registry.bindBackendSession("tab", "backend", 1);
  const first = {
    sessionId: "backend",
    channelId: 1,
    subscriptionId: 1,
  } as unknown as SessionChannelLease;
  const next = { ...first, subscriptionId: 2 } as unknown as SessionChannelLease;
  registry.setActiveSessionChannel(first, true);
  registry.setActiveSessionChannel(next, true);
  registry.setActiveSessionChannel(first, false);
  assert.equal(registry.getActiveSessionChannelId("tab"), 1);
  registry.setActiveSessionChannel(next, false);
  assert.equal(registry.getActiveSessionChannelId("tab"), null);
  registry.setActiveSessionChannel(
    { ...next, channelId: null } as unknown as SessionChannelLease,
    true,
  );
  assert.equal(registry.getActiveSessionChannelId("tab"), null);
  registry.clearConnectionRuntime("tab");
  registry.setActiveSessionChannel(next, true);
  assert.equal(registry.getActiveSessionChannelId("tab"), null);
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
  assert.equal(
    (registry.getConnectionState("tab") as unknown as Record<string, unknown>).finalOutput,
    undefined,
  );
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
  assert.equal(metrics.value!.latencyMs, 1);
  registry.setRuntimeMetrics("a", null);
  assert.equal(metrics.value, null);
  registry.beginSessionAttempt("b", "profile", 2, "other");
  assert.equal(state.value, first);
  assert.equal(reads, 1);
  registry.clearConnectionRuntime("a");
  assert.notEqual(state.value, first);
});

test("applyOpenResponse writes capabilities, desktop bridges and serial metadata for the bound backend session", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("tab-1", "profile-1", 1, "req-1");
  registry.bindBackendSession("tab-1", "backend-1", 1);

  registry.applyOpenResponse("tab-1", {
    status: "connected",
    sessionId: "backend-other",
    capabilities: { shell: false, metrics: false },
    vncBridge: { url: "ws://other" },
  });
  assert.equal(registry.getCapabilities("tab-1").shell, false);
  assert.equal(registry.getVncBridge("tab-1"), null);

  registry.applyOpenResponse("tab-1", {
    status: "connected",
    sessionId: "backend-1",
    capabilities: { shell: true, serialBaudDetection: true },
    vncBridge: { url: "ws://vnc", authPassthrough: false },
    rdpBridge: { url: "ws://rdp", width: 1280, height: 720 },
    baudRate: 115200,
    confirmed: true,
    serialPort: "/dev/ttyUSB0",
  });

  assert.equal(registry.getCapabilities("tab-1").shell, true);
  assert.equal(registry.getCapabilities("tab-1").metrics, false);
  assert.deepEqual(registry.getVncBridge("tab-1"), { url: "ws://vnc", authPassthrough: false });
  assert.deepEqual(registry.getRdpBridge("tab-1"), { url: "ws://rdp", width: 1280, height: 720 });
  const state = registry.getConnectionState("tab-1");
  assert.equal(state.detectedBaudRate, 115200);
  assert.equal(state.detectedBaudConfirmed, true);
  assert.equal(state.detectedSerialPort, "/dev/ttyUSB0");
});

test("serial profile key lives on the session record and is cleared with runtime", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("tab-1", "profile-1", 1, "req-1");
  registry.setSerialProfileKey("tab-1", "fp-1");
  assert.equal(registry.getSerialProfileKey("tab-1"), "fp-1");
  // 重新尝试不丢串口参数指纹；closeSession 清理运行时才释放。
  registry.beginSessionAttempt("tab-1", "profile-1", 2, "req-2");
  assert.equal(registry.getSerialProfileKey("tab-1"), "fp-1");
  registry.clearConnectionRuntime("tab-1");
  assert.equal(registry.getSerialProfileKey("tab-1"), "");
});
