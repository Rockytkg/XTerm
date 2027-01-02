import assert from "node:assert/strict";
import { effectScope, ref } from "vue";
import { register } from "node:module";
import test from "node:test";
import { createConnectionRuntime } from "../src/stores/connectionRuntime.ts";
import { createHostKeyPromptController } from "../src/stores/hostKeyPromptController.ts";
import { createSshCredentialPromptController } from "../src/stores/sshCredentialPromptController.ts";
import { createPasswordSavePromptController } from "../src/stores/passwordSavePromptController.ts";
import { createWorkspaceSessionRegistry } from "../src/stores/workspaceSessionRegistry.ts";
import type { CatalogConnection, SessionInstance } from "../src/stores/connectionTypes.ts";
import type { WorkspaceSessionControllerDeps } from "../src/stores/workspaceSessionController.ts";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, serviceRunnerState } =
  await import("./helpers/mockServiceRunner.ts");
const { createWorkspaceSessionController } =
  await import("../src/stores/workspaceSessionController.ts");

function setupController() {
  resetServiceRunnerState();
  const records = new Map<string, CatalogConnection>([
    ["conn-a", { id: "conn-a", name: "a", protocol: "ssh", host: "10.0.0.1" } as CatalogConnection],
    [
      "conn-b",
      { id: "conn-b", name: "b", protocol: "telnet", host: "10.0.0.2" } as CatalogConnection,
    ],
  ]);
  const catalog: WorkspaceSessionControllerDeps["catalog"] = {
    getConnection: (id) => records.get(id) ?? null,
    patchCatalog: () => true,
    removeProfile: (id) => records.delete(id),
    upsertExternal: () => true,
    removeExternal: () => {},
  };
  const sessionInstances = new Map<string, SessionInstance>();
  const activeConnection = ref("");
  const connectionRuntime = createConnectionRuntime();
  const sessionRegistry = createWorkspaceSessionRegistry();
  const gate = Promise.withResolvers<unknown>();
  const getConnection = catalog.getConnection;

  const scope = effectScope();
  const controller = scope.run(() =>
    createWorkspaceSessionController({
      sessionInstances,
      activeTerminalSize: ref({ cols: 80, rows: 24 }),
      activeConnection,
      activeTab: ref("shell"),
      preferences: { value: { terminalType: "xterm-256color" } },
      connectionRuntime,
      sessionRegistry,
      catalog,
      prompts: {
        hostKey: createHostKeyPromptController(),
        sshCredential: createSshCredentialPromptController({ getConnection }),
        passwordSave: createPasswordSavePromptController({ getConnection }),
      },
      refreshConnectionList: async () => {},
      closeSessionRecording: async () => {},
      forgetRuntimeMetricsSession: () => {},
      presentationGate: { wait: () => gate.promise, cancel: () => true },
    }),
  )!;
  return {
    scope,
    controller,
    sessionInstances,
    activeConnection,
    sessionRegistry,
    connectionRuntime,
    releaseGate: gate.resolve,
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("sessionInstances Map is the single membership source and backendSessionId lives in registry", async () => {
  const { scope, controller, sessionInstances, activeConnection, sessionRegistry, releaseGate } =
    setupController();
  try {
    assert.equal(controller.connectTo("conn-a"), true);
    assert.equal(controller.connectTo("conn-b"), true);
    const [s1, s2] = [...sessionInstances.keys()];
    assert.deepEqual([sessionInstances.size, activeConnection.value], [2, s2]);
    assert.equal("sessionId" in sessionInstances.get(s1)!, false);

    releaseGate("ready");
    await flushMicrotasks();
    const opens = serviceRunnerState.pending.filter(
      (item) => item.command === "terminal_connection_open",
    );
    assert.equal(opens.length, 2);
    for (const item of opens) {
      const request = (item.payload as { request: { connectionId: string } }).request;
      item.resolve({
        status: "connected",
        sessionId: request.connectionId.replace("conn", "backend"),
        capabilities: { shell: true },
      });
    }
    await flushMicrotasks();

    assert.equal(sessionRegistry.getBackendSessionId(s1), "backend-a");
    assert.equal(sessionRegistry.getFrontendSessionId("backend-a"), s1);
    assert.equal(sessionRegistry.getCapabilities(s1).shell, true);

    const closing = controller.closeSession(s1);
    await flushMicrotasks();
    for (const item of serviceRunnerState.pending) {
      if (item.command === "terminal_session_close") item.resolve(null);
    }
    assert.equal(await closing, true);
    assert.deepEqual(
      [...sessionInstances.keys(), sessionRegistry.getBackendSessionId(s1), activeConnection.value],
      [s2, "", s2],
    );
  } finally {
    scope.stop();
  }
});

test("connectTo refusal keeps existing session membership unchanged", () => {
  const { scope, controller, sessionInstances, connectionRuntime } = setupController();
  try {
    assert.equal(controller.connectTo("conn-a"), true);
    const sessionId = [...sessionInstances.keys()][0];
    connectionRuntime.cancel(sessionId);
    assert.equal(controller.connectTo("conn-a", { sessionId, forceReconnect: true }), false);
    assert.deepEqual([...sessionInstances.keys()], [sessionId]);
  } finally {
    scope.stop();
  }
});

test("attempt tokens isolate stale attempts and finish releases the session for retry", () => {
  const runtime = createConnectionRuntime();
  const first = runtime.begin("session-1");
  const second = runtime.begin("session-1");

  assert.equal(runtime.isCurrent("session-1", first), false);
  assert.equal(runtime.isCurrent("session-1", second), true);

  runtime.finish("session-1", first);
  assert.equal(runtime.isCurrent("session-1", second), true);
  runtime.finish("session-1", second);
  assert.equal(runtime.isPending("session-1"), false);

  const retry = runtime.begin("session-1");
  assert.notEqual(retry, null);
  assert.equal(runtime.isCurrent("session-1", retry), true);
});

test("cancel blocks begin until closeComplete (session close in flight)", () => {
  const runtime = createConnectionRuntime();
  const attempt = runtime.begin("session-1");

  runtime.cancel("session-1", attempt);
  assert.equal(runtime.begin("session-1"), null);

  runtime.closeComplete("session-1");
  assert.notEqual(runtime.begin("session-1"), null);
});

test("host-key prompts require session identity and parallel prompts survive selective cancel", () => {
  const controller = createHostKeyPromptController();
  assert.equal(controller.setPrompt({ connectionId: "connection-1" }), false);
  assert.equal(controller.hostKeyPrompt.value, null);

  for (const sessionId of ["one", "two", "three"]) {
    assert.equal(controller.setPrompt({ connectionId: "server", sessionId }), true);
  }
  assert.equal(controller.cancelPromptForConnection("server", "two"), true);
  assert.deepEqual(controller.answerPrompt("once")?.prompt.sessionId, "one");
  assert.deepEqual(controller.answerPrompt("cancel")?.prompt.sessionId, "three");
  assert.equal(controller.hostKeyPrompt.value, null);
});
