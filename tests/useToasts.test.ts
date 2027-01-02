import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { showToast, useToasts } from "../src/composables/useToasts.ts";

// node --test 环境没有 window；useToasts 通过 window.setTimeout 调度，
// 这里用委托 stub 保证拿到的是 mock.timers 替换后的全局函数。
globalThis.window = {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
} as unknown as Window & typeof globalThis;
mock.timers.enable({ apis: ["setTimeout"] });

function findToast(id: string) {
  return useToasts().toasts.value.find((toast) => toast.id === id)!;
}

// 各用例共享模块级 toast 列表，用例开头先清空，避免跨用例累积触发堆叠上限。
function clearAllToasts() {
  for (const toast of [...useToasts().toasts.value]) {
    useToasts().dismissToast(toast.id);
  }
  mock.timers.tick(180); // 退场动画结束后移除
}

test("showToast defaults duration by type", () => {
  const infoId = showToast({ type: "info", title: "i" });
  assert.equal(findToast(infoId).duration, 3_200);

  const loadingId = showToast({ type: "loading", title: "l" });
  assert.equal(findToast(loadingId).duration, 600_000);
});

test("updateToast drops the loading duration so result toasts auto-dismiss", () => {
  // 回归：loading（10 分钟兜底）更新为 success 后曾沿用旧时长，提示迟迟不消失。
  const id = showToast({ type: "loading", title: "detecting" });
  assert.equal(findToast(id).duration, 600_000);

  useToasts().updateToast(id, { type: "success", title: "done" });
  assert.equal(findToast(id).duration, 3_200);

  mock.timers.tick(3_200);
  assert.equal(findToast(id).open, false);
  mock.timers.tick(180); // 退场动画结束后移除
  assert.equal(findToast(id), undefined);
});

test("updateToast respects an explicit duration in the patch", () => {
  const id = showToast({ type: "loading", title: "x" });
  useToasts().updateToast(id, { type: "error", title: "y", duration: 5_000 });
  assert.equal(findToast(id).duration, 5_000);

  mock.timers.tick(5_000);
  assert.equal(findToast(id).open, false);
});

test("updateToast recreates a toast that was already dismissed", () => {
  clearAllToasts();
  const id = showToast({ type: "loading", title: "x" });
  useToasts().dismissToast(id);
  mock.timers.tick(180);
  assert.equal(findToast(id), undefined);

  useToasts().updateToast(id, { type: "success", title: "done" });
  assert.equal(findToast(id).type, "success");
  assert.equal(findToast(id).duration, 3_200);
});

test("showToast evicts the oldest non-loading toast beyond the cap", () => {
  clearAllToasts();
  const loadingId = showToast({ type: "loading", title: "keep" });
  const ids = Array.from({ length: 5 }, (_, index) =>
    showToast({ type: "info", title: `t${index}` }),
  );

  const remaining = useToasts().toasts.value.map((toast) => toast.id);
  assert.equal(remaining.length, 5);
  // 最旧的 info 被淘汰，loading 与最新的提示保留。
  assert.equal(remaining.includes(ids[0]), false);
  assert.ok(remaining.includes(loadingId));
  assert.ok(remaining.includes(ids[4]));
});

test("new errors remain visible when every slot is loading", () => {
  clearAllToasts();
  const ids = Array.from({ length: 5 }, () => showToast({ type: "loading" }));
  const error = showToast({ type: "error" });
  assert.equal(findToast(ids[0]), undefined);
  assert.equal(findToast(error).open, true);
  assert.equal(useToasts().toasts.value.length, 5);
});

test("a result arriving during pause gets its full duration after resume", () => {
  clearAllToasts();
  const id = showToast({ type: "loading" });
  const { setPaused, updateToast } = useToasts();
  setPaused(true);
  updateToast(id, { type: "success", duration: 500 });
  mock.timers.tick(1000);
  assert.equal(findToast(id).open, true);
  setPaused(false);
  mock.timers.tick(499);
  assert.equal(findToast(id).open, true);
  mock.timers.tick(1);
  assert.equal(findToast(id).open, false);
});
