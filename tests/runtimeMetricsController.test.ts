import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";

import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, nextResolve) {
      try {
        return await nextResolve(specifier, context);
      } catch (error) {
        if (
          error?.code === "ERR_MODULE_NOT_FOUND" &&
          (specifier.startsWith("./") || specifier.startsWith("../"))
        ) {
          return nextResolve(specifier + ".ts", context);
        }
        if (error?.code === "ERR_UNSUPPORTED_DIR_IMPORT") {
          return nextResolve(specifier + "/index.js", context);
        }
        throw error;
      }
    }
  `)}`,
  import.meta.url,
);

type InvokeHandler = (payload: any) => unknown;

const ipcCalls: Array<{ command: string; payload: unknown }> = [];
let invokeHandlers: Record<string, InvokeHandler | undefined> = {};

globalThis.window = {
  setTimeout: (...args: any[]) => (setTimeout as (...a: any[]) => any)(...args),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    unregisterCallback: () => {},
    invoke: (command: string, payload: unknown) => {
      if (command.startsWith("plugin:log|")) return Promise.resolve(null);
      ipcCalls.push({ command, payload });
      const handler = invokeHandlers[command];
      return handler ? handler(payload) : Promise.resolve(null);
    },
  },
} as unknown as Window & typeof globalThis;

const { createWorkspaceRuntimeMetricsController } =
  await import("../src/stores/workspaceRuntimeMetricsController.ts");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve: (value?: unknown) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountMetrics({ activeChannelRef }: { activeChannelRef: { value: string } }) {
  const activeConnection = ref("conn-1");
  const activeConnectionInfo = ref({
    connectionId: "conn-1",
    sessionId: "s1",
    capabilities: { metrics: true },
  });
  let sessionId = "s1";
  const scope = effectScope();
  scope.run(() => {
    createWorkspaceRuntimeMetricsController({
      activeConnection,
      activeConnectionInfo,
      getActiveSession: () => sessionId,
      getActiveBackendChannel: () => activeChannelRef.value as unknown as number | null,
    });
  });
  // 触发首次 watch 调度启动 settle 定时器。
  activeChannelRef.value = "chan-1";
  await nextTick();
  return {
    setSession(nextSession: string, channel = "chan-1") {
      sessionId = nextSession;
      activeConnectionInfo.value = {
        connectionId: "conn-1",
        sessionId: nextSession,
        capabilities: nextSession ? { metrics: true } : { metrics: false },
      };
      activeChannelRef.value = channel;
    },
    dispose: () => scope.stop(),
  };
}

test("start/stop 严格串行：start 未完成前不发 stop，start 完成后才执行排队的 stop", async () => {
  invokeHandlers = {};
  ipcCalls.length = 0;
  const startGate = deferred();
  const order: string[] = [];
  invokeHandlers.terminal_metrics_start = () => {
    order.push("start");
    return startGate.promise.then(() => {
      order.push("start-resolved");
    });
  };
  invokeHandlers.terminal_metrics_stop = () => {
    order.push("stop");
    return Promise.resolve();
  };

  const activeChannelRef = ref("");
  const mounted = await mountMetrics({ activeChannelRef });
  try {
    await sleep(300);
    assert.deepEqual(order, ["start"]);

    mounted.setSession("s2", "chan-2");
    await nextTick();
    mounted.setSession("s1", "chan-1");
    await nextTick();
    await sleep(10);
    assert.deepEqual(order, ["start"], "stop must queue behind the in-flight start");

    startGate.resolve();
    await sleep(300);
    assert.ok(order.indexOf("stop") > order.indexOf("start-resolved"));
  } finally {
    mounted.dispose();
  }
});

test("会话切换只按活跃会话发一次 stop，CONNECTION_NOT_ACTIVE 幂等容错不阻断后续 start", async () => {
  invokeHandlers = {};
  ipcCalls.length = 0;
  const order: string[] = [];
  invokeHandlers.terminal_metrics_start = (payload) => {
    order.push(`start:${payload.request.sessionId}`);
    return Promise.resolve();
  };
  invokeHandlers.terminal_metrics_stop = (payload) => {
    order.push(`stop:${payload.request.sessionId}`);
    return Promise.reject('{"code":"CONNECTION_NOT_ACTIVE","detail":"already gone"}');
  };

  const activeChannelRef = ref("");
  const mounted = await mountMetrics({ activeChannelRef });
  try {
    await sleep(300);
    mounted.setSession("s2", "chan-2");
    await nextTick();
    await sleep(300);
    mounted.setSession("s2", "chan-2");
    await nextTick();
    await sleep(50);

    assert.deepEqual(order, ["start:s1", "stop:s1", "start:s2"]);
  } finally {
    mounted.dispose();
  }
});

test("start/stop 抛错只记录不抛出，也不阻断后续生命周期链上的任务", async () => {
  invokeHandlers = {};
  ipcCalls.length = 0;
  const order: string[] = [];
  invokeHandlers.terminal_metrics_start = (payload) => {
    order.push(`start:${payload.request.sessionId}`);
    return payload.request.sessionId === "s1"
      ? Promise.reject(new Error("start boom"))
      : Promise.resolve();
  };
  invokeHandlers.terminal_metrics_stop = (payload) => {
    order.push(`stop:${payload.request.sessionId}`);
    return Promise.reject(new Error("stop boom"));
  };

  const activeChannelRef = ref("");
  const mounted = await mountMetrics({ activeChannelRef });
  try {
    await sleep(300);
    mounted.setSession("s2", "chan-2");
    await nextTick();
    await sleep(300);
    mounted.setSession("s3", "chan-3");
    await nextTick();
    await sleep(300);

    // s1 start 失败：entry.started 仍为 false，不空发 stop:s1。
    assert.equal(order.includes("stop:s1"), false);
    // s2 start 成功后的 stop:s2 拒绝只记日志，后续 start:s3 照常执行。
    const seq = [
      order.indexOf("start:s1"),
      order.indexOf("start:s2"),
      order.indexOf("stop:s2"),
      order.indexOf("start:s3"),
    ];
    assert.ok(
      seq.every((index) => index >= 0),
      order.join(","),
    );
    assert.deepEqual(
      seq,
      [...seq].sort((a, b) => a - b),
      order.join(","),
    );
  } finally {
    mounted.dispose();
  }
});
