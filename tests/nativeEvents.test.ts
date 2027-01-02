import assert from "node:assert/strict";
import test from "node:test";
import {
  createDisposerGroup,
  normalizeUnsubscribe,
  subscribeNative,
} from "../src/services/nativeEvents.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("normalizeUnsubscribe and disposer group run late handles once and keep track failures", async () => {
  const pending = Promise.withResolvers<() => void>();
  let calls = 0;
  const unsubscribe = normalizeUnsubscribe(pending.promise);
  unsubscribe();
  unsubscribe();
  assert.equal(calls, 0);
  pending.resolve(() => {
    calls += 1;
  });
  await settle();
  assert.equal(calls, 1);

  const group = createDisposerGroup();
  const late = Promise.withResolvers<() => void>();
  const tracked = group.track(late.promise);
  group.dispose();
  group.dispose();
  assert.equal(group.isDisposed(), true);
  late.resolve(() => {
    calls += 1;
  });
  (await tracked)();
  assert.equal(calls, 2);

  const fresh = createDisposerGroup();
  await assert.rejects(fresh.track(Promise.reject(new Error("listen failed"))), /listen failed/);
  assert.equal(fresh.isDisposed(), false);
  fresh.dispose();
});

test("subscribeNative unsubscribes cleanly before listen resolves and blocks late callbacks", async (t) => {
  const previousWindow = (globalThis as Record<string, any>).window;
  const listenGate = Promise.withResolvers<number>();
  const invokeCalls: Array<{ cmd: string; args: Record<string, any> }> = [];
  const callbacks = new Map<number, (event: unknown) => void>();
  let nextCallbackId = 1;

  (globalThis as Record<string, any>).window = {
    __TAURI_INTERNALS__: {
      transformCallback(callback: (event: unknown) => void) {
        const id = nextCallbackId++;
        callbacks.set(id, callback);
        return id;
      },
      invoke(cmd: string, args: Record<string, any>) {
        invokeCalls.push({ cmd, args });
        return cmd === "plugin:event|listen" ? listenGate.promise : Promise.resolve();
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
  };
  t.after(() => {
    if (previousWindow === undefined) delete (globalThis as Record<string, any>).window;
    else (globalThis as Record<string, any>).window = previousWindow;
  });

  const received: number[] = [];
  const unsubscribe = subscribeNative<number>("counter", (payload) => {
    received.push(payload);
  });
  assert.equal(typeof unsubscribe, "function");
  await settle();
  const listenCall = invokeCalls.find((call) => call.cmd === "plugin:event|listen")!;
  unsubscribe();
  listenGate.resolve(77);
  await settle();

  const unlistenCalls = invokeCalls.filter((call) => call.cmd === "plugin:event|unlisten");
  assert.equal(unlistenCalls.length, 1);
  assert.equal(unlistenCalls[0]?.args.eventId, 77);
  callbacks.get(listenCall.args.handler)?.({ payload: 1 });
  assert.deepEqual(received, []);
  assert.doesNotThrow(unsubscribe);
});
