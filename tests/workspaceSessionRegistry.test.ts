import { computed } from "vue";
import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_EVENT } from "../src/stores/connectionStateMachine.ts";
import { createWorkspaceSessionRegistry } from "../src/stores/workspaceSessionRegistry.ts";
import type { SessionChannelLease } from "../src/stores/connectionTypes.ts";

const failEvent = (detail: string) => ({
  type: CONNECTION_EVENT.SESSION_FAILED,
  payload: { detail },
});

function boundRegistry(onRetireBackendSession?: (id: string) => void, attemptToken = 1) {
  const registry = createWorkspaceSessionRegistry(
    onRetireBackendSession ? { onRetireBackendSession } : {},
  );
  registry.beginSessionAttempt("s", "connection-1", attemptToken, `open-${attemptToken}`);
  registry.bindBackendSession("s", "backend-1", attemptToken);
  return registry;
}

test("early failure/final output is buffered until binding; failed open blocks bridge state; reconnect drops output", () => {
  const other = createWorkspaceSessionRegistry();
  other.beginSessionAttempt("frontend", "connection-1", 1, "open-1");
  assert.deepEqual(
    other.dispatchBackendConnectionEvent(
      "backend",
      "connection-1",
      failEvent("negotiation failed"),
    ),
    {
      routing: "buffered",
    },
  );
  assert.equal(other.bindBackendSession("frontend", "backend", 1), true);
  other.applyOpenResponse("frontend", {
    status: "connected",
    sessionId: "backend",
    capabilities: { metrics: true },
    vncBridge: { port: 1234 },
  });
  const st = other.getConnectionState("frontend");
  assert.deepEqual(
    [other.getBackendSessionId("frontend"), st.status, other.getVncBridge("frontend")],
    ["", "failed", null],
  );

  // registry 尚未绑定 backend 时也缓冲提前到达的 finalOutput，绑定后只消费一次。
  const fresh = createWorkspaceSessionRegistry();
  fresh.beginSessionAttempt("tab", "profile", 1, "request");
  const finalOutput = { sessionId: "backend", data: "bye", startOffset: 0, endOffset: 3 };
  fresh.dispatchBackendConnectionEvent("backend", "profile", {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { finalOutput },
  });
  fresh.bindBackendSession("tab", "backend", 1);
  assert.equal(
    (fresh.getConnectionState("tab") as unknown as Record<string, unknown>).finalOutput,
    undefined,
  );
  assert.deepEqual(fresh.takeFinalOutput("tab", "backend"), finalOutput);
  assert.equal(fresh.takeFinalOutput("tab"), null);

  fresh.dispatchBackendConnectionEvent("backend", "profile", {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { finalOutput },
  });
  fresh.beginSessionAttempt("tab", "profile", 2, "second");
  assert.equal(fresh.takeFinalOutput("tab"), null);
});

test("beginning a new attempt resets runtime metadata and metrics but keeps serial profile key", () => {
  const registry = boundRegistry();
  registry.setRuntimeMetrics("s", { latencyMs: 12 });
  registry.setSerialProfileKey("s", "fp-1");

  registry.beginSessionAttempt("s", "connection-1", 2, "open-2");

  assert.deepEqual(
    [registry.getRuntimeMetrics("s"), registry.getBackendSessionId("s")],
    [null, ""],
  );
  assert.equal(registry.getSerialProfileKey("s"), "fp-1");
  assert.deepEqual(
    registry.dispatchBackendConnectionEvent("backend-1", "connection-1", failEvent("late")),
    { routing: "stale" },
  );
  assert.equal(registry.getConnectionState("s").status, "connecting");

  registry.clearConnectionRuntime("s");
  assert.equal(registry.getSerialProfileKey("s"), "");
});

test("superseded attempt token or retired backend cannot bind", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("s", "connection-1", 1, "open-1");
  registry.beginSessionAttempt("s", "connection-1", 2, "open-2");

  assert.equal(registry.getFrontendSessionIdForOpenRequest("open-1"), "");
  assert.equal(registry.getFrontendSessionIdForOpenRequest("open-2"), "s");
  assert.equal(registry.bindBackendSession("s", "backend-old", 1), false);
  assert.equal(registry.bindBackendSession("s", "backend-current", 2), true);
  assert.equal(registry.getFrontendSessionId("backend-current"), "s");

  registry.unbindBackendSession("s");
  assert.equal(
    registry.bindBackendSession("s", "backend-current", 2),
    false,
    "已解绑退休的 backend 不可复绑",
  );
});

test("late panel cleanup cannot clear another lease or recreate a closed tab", () => {
  const registry = boundRegistry();
  const lease = {
    sessionId: "backend-1",
    channelId: 1,
    subscriptionId: 1,
  } as unknown as SessionChannelLease;
  const next = { ...lease, subscriptionId: 2 } as unknown as SessionChannelLease;
  registry.setActiveSessionChannel(lease, true);
  registry.setActiveSessionChannel(next, true);
  registry.setActiveSessionChannel(lease, false);
  assert.equal(registry.getActiveSessionChannelId("s"), 1);
  registry.setActiveSessionChannel(next, false);
  assert.equal(registry.getActiveSessionChannelId("s"), null);
  registry.setActiveSessionChannel(
    { ...next, channelId: null } as unknown as SessionChannelLease,
    true,
  );
  assert.equal(registry.getActiveSessionChannelId("s"), null);
  registry.clearConnectionRuntime("s");
  registry.setActiveSessionChannel(next, true);
  assert.equal(registry.getActiveSessionChannelId("s"), null);
});

test("retiring a replaced/rebound session releases it once; close/unbind opt-out skip release", () => {
  const released: string[] = [];
  const registry = boundRegistry((id) => released.push(id));

  registry.bindBackendSession("s", "backend-2", 1);
  assert.deepEqual(released, ["backend-1"]);
  registry.beginSessionAttempt("s", "connection-1", 2, "open-2");
  assert.deepEqual(released, ["backend-1", "backend-2"]);

  registry.bindBackendSession("s", "backend-3", 2);
  registry.dispatchBackendConnectionEvent("backend-3", "connection-1", {
    type: CONNECTION_EVENT.SESSION_CLOSED,
  });
  assert.deepEqual(released, ["backend-1", "backend-2"], "后端自行结束不再冗余 release");

  const unbound = boundRegistry((id) => released.push(id));
  assert.equal(unbound.unbindBackendSession("s", { releaseBackend: false }), "backend-1");
  assert.deepEqual(released, ["backend-1", "backend-2"]);

  const bare = boundRegistry();
  bare.beginSessionAttempt("s", "c", 2, "o2");
  assert.equal(bare.getBackendSessionId("s"), "");
});

test("metrics updates invalidate only subscribers to that session's metrics", () => {
  const registry = createWorkspaceSessionRegistry();
  registry.beginSessionAttempt("a", "profile", 1, "request");
  let reads = 0;
  const state = computed(() => (reads++, registry.getConnectionState("a")));
  const metrics = computed(() => registry.getRuntimeMetrics("a"));
  const first = state.value;
  assert.equal(metrics.value, null);
  registry.setRuntimeMetrics("a", { latencyMs: 1 });
  assert.equal(metrics.value!.latencyMs, 1);
  registry.setRuntimeMetrics("a", null);
  assert.equal(metrics.value, null);
  registry.beginSessionAttempt("b", "profile", 2, "other");
  assert.strictEqual(state.value, first);
  assert.equal(reads, 1);
  registry.clearConnectionRuntime("a");
  assert.ok(state.value !== first);
});

test("applyOpenResponse writes capabilities, desktop bridges and serial metadata only for bound backend", () => {
  const registry = boundRegistry();
  registry.applyOpenResponse("s", {
    status: "connected",
    sessionId: "backend-other",
    capabilities: { shell: false, metrics: false },
    vncBridge: { url: "ws://other" },
  });
  assert.equal(registry.getCapabilities("s").shell, false);
  assert.equal(registry.getVncBridge("s"), null);

  registry.applyOpenResponse("s", {
    status: "connected",
    sessionId: "backend-1",
    capabilities: { shell: true, serialBaudDetection: true },
    vncBridge: { url: "ws://vnc", authPassthrough: false },
    baudRate: 115200,
    confirmed: true,
    serialPort: "/dev/ttyUSB0",
  });

  const caps = registry.getConnectionState("s");
  assert.deepEqual(
    [registry.getCapabilities("s").shell, registry.getCapabilities("s").metrics],
    [true, false],
  );
  assert.deepEqual(registry.getVncBridge("s"), { url: "ws://vnc", authPassthrough: false });
  assert.deepEqual(
    [caps.detectedBaudRate, caps.detectedBaudConfirmed, caps.detectedSerialPort],
    [115200, true, "/dev/ttyUSB0"],
  );
});
