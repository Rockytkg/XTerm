import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { MaybeAsyncUnsubscribe, Unsubscribe } from "../src/services/nativeEvents.ts";
import { createAsyncListenerLifecycle } from "../src/utils/asyncListeners.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("attach-detach-attach while subscribe is pending keeps final mount state and unsubscribes on final detach", async () => {
  const subscription = Promise.withResolvers<Unsubscribe>();
  const unlisten = mock.fn((): void => {});
  const subscribe = mock.fn(() => subscription.promise);
  const lifecycle = createAsyncListenerLifecycle({ subscribe });

  const first = lifecycle.attach();
  lifecycle.detach();
  const second = lifecycle.attach();
  assert.equal(second, first);
  assert.equal(subscribe.mock.calls.length, 1);

  subscription.resolve(unlisten);
  await first;
  await settle();
  assert.equal(unlisten.mock.calls.length, 0);
  lifecycle.detach();
  assert.equal(unlisten.mock.calls.length, 1);
  lifecycle.dispose();
  assert.equal(unlisten.mock.calls.length, 1);
});

test("detach or dispose before subscribe resolves releases late handle once and blocks post-dispose attach", async () => {
  for (const action of ["detach", "dispose"] as const) {
    const subscription = Promise.withResolvers<Unsubscribe>();
    const release = mock.fn();
    const subscribe = mock.fn(() => subscription.promise);
    const lifecycle = createAsyncListenerLifecycle({ subscribe });
    const attaching = lifecycle.attach();
    lifecycle[action]();
    subscription.resolve(release);
    await attaching;
    await settle();
    assert.equal(release.mock.calls.length, 1, action);
    lifecycle.dispose();
    assert.equal(release.mock.calls.length, 1, action);
    if (action === "dispose") {
      await lifecycle.attach();
      assert.equal(subscribe.mock.calls.length, 1);
    }
  }

  const unlisten = mock.fn();
  const syncLifecycle = createAsyncListenerLifecycle({ subscribe: () => unlisten });
  const syncAttaching = syncLifecycle.attach();
  syncLifecycle.dispose();
  await syncAttaching;
  await settle();
  assert.equal(unlisten.mock.calls.length, 1);
});

test("ineligible re-attach after detach cannot revive a pending listener", async () => {
  const subscription = Promise.withResolvers<Unsubscribe>();
  const release = mock.fn();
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
});

test("subscription failure is reported once for coalesced attaches and allows explicit retry", async () => {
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
