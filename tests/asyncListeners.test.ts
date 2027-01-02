import assert from "node:assert/strict";
import { register } from "node:module";
import test, { mock } from "node:test";
import type { MaybeAsyncUnsubscribe, Unsubscribe } from "../src/services/nativeEvents.ts";

register("./helpers/mockSftpServiceLoader.ts", import.meta.url);

const { createAsyncListenerLifecycle } = await import("../src/utils/asyncListeners.ts");

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("attach→detach→attach 在首次订阅在途时保留最终挂载状态", async () => {
  const subscription = deferred<Unsubscribe>();
  const unlisten = mock.fn((): void => {});
  const subscribe = mock.fn(() => subscription.promise);
  const lifecycle = createAsyncListenerLifecycle({ subscribe });

  const firstAttach = lifecycle.attach();
  lifecycle.detach();
  const secondAttach = lifecycle.attach();
  assert.equal(secondAttach, firstAttach);
  assert.equal(subscribe.mock.calls.length, 1);

  subscription.resolve(unlisten);
  await firstAttach;
  await settle();
  assert.equal(unlisten.mock.calls.length, 0);

  lifecycle.detach();
  assert.equal(unlisten.mock.calls.length, 1);
  lifecycle.dispose();
  assert.equal(unlisten.mock.calls.length, 1);
});

test("detach 后完成的在途订阅会最终取消监听", async () => {
  const subscription = deferred<Unsubscribe>();
  const unlisten = mock.fn((): void => {});
  const lifecycle = createAsyncListenerLifecycle({ subscribe: () => subscription.promise });

  const attaching = lifecycle.attach();
  lifecycle.detach();
  subscription.resolve(unlisten);
  await attaching;
  await settle();

  assert.equal(unlisten.mock.calls.length, 1);
  lifecycle.dispose();
  assert.equal(unlisten.mock.calls.length, 1);
});

test("dispose 后完成的在途订阅会取消监听且不能重新 attach", async () => {
  const subscription = deferred<Unsubscribe>();
  const unlisten = mock.fn((): void => {});
  const subscribe = mock.fn(() => subscription.promise);
  const lifecycle = createAsyncListenerLifecycle({ subscribe });

  const attaching = lifecycle.attach();
  lifecycle.dispose();
  subscription.resolve(unlisten);
  await attaching;
  await settle();

  assert.equal(unlisten.mock.calls.length, 1);
  await lifecycle.attach();
  assert.equal(subscribe.mock.calls.length, 1);
});

test("同步订阅仍在 attach Promise 在途时 dispose 只取消一次", async () => {
  const unlisten = mock.fn();
  const lifecycle = createAsyncListenerLifecycle({ subscribe: () => unlisten });

  const attaching = lifecycle.attach();
  lifecycle.dispose();
  await attaching;
  await settle();

  assert.equal(unlisten.mock.calls.length, 1);
});

test("an ineligible attach cannot revive a pending listener after detach", async () => {
  const subscription = deferred<Unsubscribe>();
  const release = mock.fn((): void => {});
  let enabled = true;
  const lifecycle = createAsyncListenerLifecycle({
    canAttach: () => enabled,
    subscribe: () => subscription.promise,
  });
  const pending = lifecycle.attach();
  lifecycle.detach();
  enabled = false;
  await lifecycle.attach();
  subscription.resolve(release);
  await pending;
  assert.equal(release.mock.calls.length, 1);
  lifecycle.dispose();
  assert.equal(release.mock.calls.length, 1);
});

test("asynchronous subscription failure is reported once and allows explicit retry", async () => {
  const onSubscribeError = mock.fn();
  const release = mock.fn();
  const subscribe = mock.fn((): MaybeAsyncUnsubscribe => release);
  subscribe.mock.mockImplementationOnce(() => Promise.reject(new Error("registration failed")));
  const lifecycle = createAsyncListenerLifecycle({ subscribe, onSubscribeError });
  await Promise.all([lifecycle.attach(), lifecycle.attach()]);
  assert.equal(onSubscribeError.mock.calls.length, 1);
  await lifecycle.attach();
  lifecycle.dispose();
  assert.equal(release.mock.calls.length, 1);
});
