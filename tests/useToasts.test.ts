import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { showToast, useToasts } from "../src/composables/useToasts.ts";

// useToasts 通过 window.setTimeout 调度，委托给全局函数以便 mock.timers 接管。
globalThis.window = {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
} as unknown as Window & typeof globalThis;
mock.timers.enable({ apis: ["setTimeout"] });

function findToast(id: string) {
  return useToasts().toasts.value.find((toast) => toast.id === id)!;
}

function clearAllToasts() {
  for (const toast of [...useToasts().toasts.value]) useToasts().dismissToast(toast.id);
  mock.timers.tick(180);
}

test("toast 默认时长、loading 更新为结果时重置默认时长并尊重显式时长", () => {
  clearAllToasts();
  const { updateToast } = useToasts();
  assert.equal(findToast(showToast({ type: "info", title: "i" })).duration, 3_200);
  const loadingId = showToast({ type: "loading", title: "l" });
  assert.equal(findToast(loadingId).duration, 600_000);
  updateToast(loadingId, { type: "success", title: "done" });
  assert.equal(findToast(loadingId).duration, 3_200);
  mock.timers.tick(3_200);
  assert.equal(findToast(loadingId).open, false);
  mock.timers.tick(180);
  assert.equal(findToast(loadingId), undefined);

  const explicitId = showToast({ type: "loading", title: "x" });
  updateToast(explicitId, { type: "error", title: "y", duration: 5_000 });
  assert.equal(findToast(explicitId).duration, 5_000);
  mock.timers.tick(5_000);
  assert.equal(findToast(explicitId).open, false);
});

test("updateToast recreates a dismissed toast and pause/resume preserves remaining duration", () => {
  clearAllToasts();
  const id = showToast({ type: "loading" });
  useToasts().dismissToast(id);
  mock.timers.tick(180);
  useToasts().updateToast(id, { type: "success", title: "done" });
  assert.equal(findToast(id).type, "success");
  assert.equal(findToast(id).duration, 3_200);

  clearAllToasts();
  const pausedId = showToast({ type: "loading" });
  const { setPaused, updateToast } = useToasts();
  setPaused(true);
  updateToast(pausedId, { type: "success", duration: 500 });
  mock.timers.tick(1000);
  assert.equal(findToast(pausedId).open, true);
  setPaused(false);
  mock.timers.tick(499);
  assert.equal(findToast(pausedId).open, true);
  mock.timers.tick(1);
  assert.equal(findToast(pausedId).open, false);
});

test("showToast evicts oldest non-loading (or loading when all loading) beyond cap", () => {
  clearAllToasts();
  const loadingId = showToast({ type: "loading", title: "keep" });
  const ids = Array.from({ length: 5 }, (_, i) => showToast({ type: "info", title: `t${i}` }));
  const remaining = useToasts().toasts.value.map((toast) => toast.id);
  assert.equal(remaining.length, 5);
  assert.ok(
    !remaining.includes(ids[0]) && remaining.includes(loadingId) && remaining.includes(ids[4]),
  );

  clearAllToasts();
  const loadingIds = Array.from({ length: 5 }, () => showToast({ type: "loading" }));
  const errorId = showToast({ type: "error" });
  assert.equal(findToast(loadingIds[0]), undefined);
  assert.equal(findToast(errorId).open, true);
  assert.equal(useToasts().toasts.value.length, 5);
  clearAllToasts();
});
