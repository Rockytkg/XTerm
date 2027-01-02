import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import type { TestContext } from "node:test";
import { effectScope, nextTick, ref } from "vue";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, serviceRunnerState } =
  await import("./helpers/mockServiceRunner.ts");
const { createWorkspaceRuntimeMetricsController } =
  await import("../src/stores/workspaceRuntimeMetricsController.ts");

async function flushMicrotasks() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function advance(t: TestContext, ms = 260) {
  t.mock.timers.tick(ms);
  await nextTick();
  await flushMicrotasks();
}

function takeNext(command: string) {
  const i = serviceRunnerState.pending.findIndex((e) => e.command === command);
  assert.notEqual(i, -1, `no pending ${command}`);
  return serviceRunnerState.pending.splice(i, 1)[0];
}

const sessionOf = (entry: { payload?: any }) => entry.payload?.request?.sessionId as string;

async function mountMetrics(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetServiceRunnerState();
  const activeConnection = ref("conn-1");
  const activeConnectionInfo = ref({
    connectionId: "conn-1",
    sessionId: "s1",
    capabilities: { metrics: true } as Record<string, boolean>,
  });
  let sessionId = "s1";
  const activeChannel = ref("");
  const scope = effectScope();
  scope.run(() => {
    createWorkspaceRuntimeMetricsController({
      activeConnection,
      activeConnectionInfo,
      getActiveSession: () => sessionId,
      getActiveBackendChannel: () => activeChannel.value as unknown as number | null,
    });
  });
  t.after(() => scope.stop());
  activeChannel.value = "chan-1";
  await nextTick();
  return {
    async setSession(nextSession: string, channel = "chan-1") {
      sessionId = nextSession;
      activeConnectionInfo.value = {
        connectionId: "conn-1",
        sessionId: nextSession,
        capabilities: { metrics: true },
      };
      activeChannel.value = channel;
      await nextTick();
      await flushMicrotasks();
    },
  };
}

test("start/stop 严格串行：start 未完成前不发 stop，完成后才执行排队 stop", async (t) => {
  const m = await mountMetrics(t);
  await advance(t);
  const start = takeNext("terminal_metrics_start");
  assert.equal(sessionOf(start), "s1");
  await m.setSession("s2", "chan-2");
  await m.setSession("s1", "chan-1");
  assert.equal(
    serviceRunnerState.pending.filter((e) => e.command === "terminal_metrics_stop").length,
    0,
  );
  start.resolve(undefined);
  await flushMicrotasks();
  const stop = takeNext("terminal_metrics_stop");
  assert.equal(sessionOf(stop), "s1");
  stop.resolve(undefined);
  await advance(t);
  assert.equal(sessionOf(takeNext("terminal_metrics_start")), "s1");
});

test("会话切换只按活跃会话发一次 stop，CONNECTION_NOT_ACTIVE 幂等容错不阻断后续 start", async (t) => {
  const m = await mountMetrics(t);
  await advance(t);
  const seen: string[] = [];
  const firstStart = takeNext("terminal_metrics_start");
  seen.push(`start:${sessionOf(firstStart)}`);
  firstStart.resolve(undefined);
  await flushMicrotasks();
  await m.setSession("s2", "chan-2");
  const stop = takeNext("terminal_metrics_stop");
  seen.push(`stop:${sessionOf(stop)}`);
  stop.reject('{"code":"CONNECTION_NOT_ACTIVE","detail":"already gone"}');
  await advance(t);
  const secondStart = takeNext("terminal_metrics_start");
  seen.push(`start:${sessionOf(secondStart)}`);
  secondStart.resolve(undefined);
  await advance(t);
  assert.deepEqual(seen, ["start:s1", "stop:s1", "start:s2"]);
  assert.equal(serviceRunnerState.pending.length, 0);
});

test("start/stop 抛错只记录不抛出：失败的 start 不空发 stop，失败的 stop 不阻断后续 start", async (t) => {
  const m = await mountMetrics(t);
  await advance(t);
  const firstStart = takeNext("terminal_metrics_start");
  firstStart.reject(new Error("start boom"));
  await flushMicrotasks();
  assert.equal(serviceRunnerState.pending.length, 0);
  await m.setSession("s2", "chan-2");
  await advance(t);
  const secondStart = takeNext("terminal_metrics_start");
  secondStart.resolve(undefined);
  await flushMicrotasks();
  await m.setSession("s3", "chan-3");
  const stop = takeNext("terminal_metrics_stop");
  assert.equal(sessionOf(stop), "s2");
  stop.reject(new Error("stop boom"));
  await advance(t);
  assert.equal(sessionOf(takeNext("terminal_metrics_start")), "s3");
  assert.equal(serviceRunnerState.pending.length, 0);
});
