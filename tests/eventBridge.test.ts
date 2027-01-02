import assert from "node:assert/strict";
import test from "node:test";
import { createEventBridge } from "../src/utils/eventBridge.ts";

const logger = { error() {} };

test("event bridge observes events emitted while the native listener starts", async () => {
  const payloads: unknown[] = [];
  const dispose = await createEventBridge({
    eventName: "state-change",
    logName: "state.change",
    logger,
    subscribe(_eventName, handler) {
      handler({ payload: { revision: 1 } });
      return () => {};
    },
  })((payload) => payloads.push(payload));
  assert.deepEqual(payloads, [{ revision: 1 }]);
  dispose();
});

test("event bridge isolates duplicate handlers per subscription and shares one native listen", async () => {
  let emit!: (event: { payload?: unknown }) => void;
  let startCount = 0;
  let stopCount = 0;
  let calls = 0;
  const shared = () => {
    calls += 1;
  };
  const observe = createEventBridge({
    eventName: "state-change",
    logName: "state.change",
    logger,
    subscribe(_eventName, listener) {
      startCount += 1;
      emit = listener;
      return () => {
        stopCount += 1;
      };
    },
  });
  const [d1, d2] = await Promise.all([observe(shared), observe(shared)]);
  assert.equal(startCount, 1);
  emit({ payload: "first" });
  assert.equal(calls, 2);
  d1();
  emit({ payload: "second" });
  assert.equal(calls, 3);
  assert.equal(stopCount, 0);
  d2();
  d2();
  emit({ payload: "stopped" });
  assert.equal(calls, 3);
  assert.equal(stopCount, 1);
});

test("event bridge stops cleanly when last observer leaves before native subscribe resolves", async () => {
  let resolveSubscribe!: (release: () => void) => void;
  let stopCount = 0;
  const observe = createEventBridge({
    eventName: "state-change",
    logName: "state.change",
    logger,
    subscribe: () =>
      new Promise<() => void>((resolve) => {
        resolveSubscribe = resolve;
      }),
  });
  const pendingDispose = observe(() => {}).then((dispose) => dispose());
  resolveSubscribe(() => {
    stopCount += 1;
  });
  await pendingDispose;
  assert.equal(stopCount, 1);
});
