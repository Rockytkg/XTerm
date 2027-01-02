import assert from "node:assert/strict";
import test from "node:test";
import {
  createDisposerGroup,
  normalizeUnsubscribe,
  subscribeNative,
} from "../src/services/nativeEvents.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("normalizeUnsubscribe 处理 Promise 形式的退订句柄且只执行一次", async () => {
  const pending = deferred<() => void>();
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
});

test("createDisposerGroup 幂等释放并在组释放后自动清理迟到的 track 订阅", async () => {
  const group = createDisposerGroup();
  const pending = deferred<() => void>();
  let calls = 0;
  const tracked = group.track(pending.promise);

  group.dispose();
  group.dispose();
  assert.equal(group.isDisposed(), true);

  pending.resolve(() => {
    calls += 1;
  });
  const lateDisposer = await tracked;
  assert.equal(calls, 1);
  lateDisposer();
  group.add(() => {
    calls += 1;
  });
  assert.equal(calls, 2);
});

test("createDisposerGroup track 保留订阅失败原因供启动回滚", async () => {
  const group = createDisposerGroup();
  const failure = new Error("listen failed");
  await assert.rejects(group.track(Promise.reject(failure)), /listen failed/);
  assert.equal(group.isDisposed(), false);
  group.dispose();
});

test("subscribeNative 同步退订后在 listen 完成前不丢清理，且屏蔽迟到事件回调", async (t) => {
  const previousWindow = (globalThis as Record<string, any>).window;
  let resolveListen!: (eventId: number) => void;
  const listenGate = new Promise<number>((resolve) => {
    resolveListen = resolve;
  });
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
        if (cmd === "plugin:event|listen") return listenGate;
        return Promise.resolve(undefined);
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener() {},
    },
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
  const listenCall = invokeCalls.find((call) => call.cmd === "plugin:event|listen");
  assert.ok(listenCall);

  // listen 尚未 resolve 时退订，随后 resolve 应立即触发 unlisten IPC。
  unsubscribe();
  resolveListen(77);
  await settle();

  const unlistenCalls = invokeCalls.filter((call) => call.cmd === "plugin:event|unlisten");
  assert.equal(unlistenCalls.length, 1);
  assert.equal(unlistenCalls[0]?.args.eventId, 77);

  const handlerCallbackId = listenCall.args.handler;
  const nativeCallback = callbacks.get(handlerCallbackId);
  nativeCallback?.({ payload: 1 });
  assert.deepEqual(received, []);
  unsubscribe();
});
