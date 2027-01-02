import assert from "node:assert/strict";
import { effectScope, ref } from "vue";
import { register } from "node:module";
import test from "node:test";
import type { CatalogConnection, SessionInstance } from "../src/stores/connectionTypes.ts";
import type { WorkspaceSessionControllerDeps } from "../src/stores/workspaceSessionController.ts";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, serviceRunnerState } =
  await import("./helpers/mockServiceRunner.ts");
const { createWorkspaceSessionController } =
  await import("../src/stores/workspaceSessionController.ts");
const { createWorkspaceSessionRegistry } =
  await import("../src/stores/workspaceSessionRegistry.ts");
const { createConnectionRuntime } = await import("../src/stores/connectionRuntime.ts");
const { createHostKeyPromptController } = await import("../src/stores/hostKeyPromptController.ts");
const { createSshCredentialPromptController } =
  await import("../src/stores/sshCredentialPromptController.ts");
const { createPasswordSavePromptController } =
  await import("../src/stores/passwordSavePromptController.ts");

function makeCatalog(connections: CatalogConnection[]): WorkspaceSessionControllerDeps["catalog"] {
  const records = new Map(connections.map((c) => [c.id, c]));
  return {
    getConnection: (id: string) => records.get(id) ?? null,
    patchCatalog: () => true,
    removeProfile: (id: string) => records.delete(id),
    upsertExternal: () => true,
    removeExternal: () => {},
  };
}

function setupController() {
  resetServiceRunnerState();
  const conns = [
    {
      id: "conn-a",
      name: "host-a",
      protocol: "ssh",
      host: "10.0.0.1",
      user: "root",
      external: false,
      source: "profile",
    },
    {
      id: "conn-b",
      name: "host-b",
      protocol: "telnet",
      host: "10.0.0.2",
      user: "",
      external: false,
      source: "profile",
    },
  ];
  const sessionInstances = new Map<string, SessionInstance>();
  const activeConnection = ref("");
  const activeTab = ref("shell");
  const connectionRuntime = createConnectionRuntime();
  const sessionRegistry = createWorkspaceSessionRegistry();
  const catalog = makeCatalog(conns);
  const hostKey = createHostKeyPromptController();
  const sshCredential = createSshCredentialPromptController({
    getConnection: catalog.getConnection,
  });
  const passwordSave = createPasswordSavePromptController({
    getConnection: catalog.getConnection,
  });
  let gateResolve: (value?: unknown) => void = () => {};
  const gatePromise = new Promise<unknown>((resolve) => {
    gateResolve = resolve;
  });

  const scope = effectScope();
  const controller = scope.run(() =>
    createWorkspaceSessionController({
      sessionInstances,
      activeTerminalSize: ref({ cols: 80, rows: 24 }),
      activeConnection,
      activeTab,
      preferences: { value: { terminalType: "xterm-256color" } },
      connectionRuntime,
      sessionRegistry,
      catalog,
      prompts: { hostKey, passwordSave, sshCredential },
      refreshConnectionList: async () => {},
      closeSessionRecording: async () => {},
      forgetRuntimeMetricsSession: () => {},
      presentationGate: {
        wait: () => gatePromise,
        cancel: () => true,
      },
    }),
  )!;

  return {
    scope,
    controller,
    sessionInstances,
    activeConnection,
    activeTab,
    sessionRegistry,
    connectionRuntime,
    releaseGate: gateResolve,
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("sessionInstances Map is the single membership/order source and backendSessionId lives only in registry", async () => {
  const { scope, controller, sessionInstances, activeConnection, sessionRegistry, releaseGate } =
    setupController();
  try {
    assert.equal(controller.connectTo("conn-a"), true);
    assert.equal(controller.connectTo("conn-b"), true);
    const [s1, s2] = [...sessionInstances.keys()];
    assert.equal(sessionInstances.size, 2);
    assert.equal(activeConnection.value, s2);
    assert.equal("sessionId" in sessionInstances.get(s1)!, false);

    // presentation gate 放行后才发起后台 open IPC。
    releaseGate("ready");
    await flushMicrotasks();
    const opens = serviceRunnerState.pending.filter(
      (item) => item.command === "terminal_connection_open",
    ) as unknown as Array<{
      payload: { request: { connectionId: string } };
      resolve: (value: unknown) => void;
    }>;
    assert.equal(opens.length, 2);
    const openA = opens.find((item) => item.payload.request.connectionId === "conn-a");
    const openB = opens.find((item) => item.payload.request.connectionId === "conn-b");
    openA!.resolve({ status: "connected", sessionId: "backend-a", capabilities: { shell: true } });
    openB!.resolve({ status: "connected", sessionId: "backend-b", capabilities: { shell: true } });
    await flushMicrotasks();

    assert.equal(sessionRegistry.getBackendSessionId(s1), "backend-a");
    assert.equal(sessionRegistry.getBackendSessionId(s2), "backend-b");
    assert.equal(sessionRegistry.getFrontendSessionId("backend-a"), s1);
    assert.equal(sessionRegistry.getCapabilities(s1).shell, true);
    assert.equal("sessionId" in sessionInstances.get(s1)!, false);

    // 后端会话结束时 registry 解绑单一权威字段，实例无需手动同步 sessionId。
    const closing = controller.closeSession(s1);
    await flushMicrotasks();
    const closeCalls = serviceRunnerState.pending.filter(
      (item) => item.command === "terminal_session_close",
    );
    closeCalls.forEach((item) => item.resolve(null));
    assert.equal(await closing, true);

    assert.deepEqual([...sessionInstances.keys()], [s2]);
    assert.equal(sessionInstances.has(s1), false);
    assert.equal(sessionRegistry.getBackendSessionId(s1), "");
    assert.equal(activeConnection.value, s2);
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
    const refused = controller.connectTo("conn-a", { sessionId, forceReconnect: true });
    assert.equal(refused, false);
    assert.equal(sessionInstances.has(sessionId), true, "已有会话重连被拒时不应删除原会话");

    assert.equal(sessionInstances.size, 1);
    assert.deepEqual([...sessionInstances.keys()], [sessionId]);
  } finally {
    scope.stop();
  }
});
