import assert from "node:assert/strict";
import test from "node:test";
import { createWheelAccumulator } from "../src/utils/wheelAccumulator.ts";

function createSink(options: Omit<Parameters<typeof createWheelAccumulator>[0], "send"> = {}) {
  const sent: number[] = [];
  const accumulator = createWheelAccumulator({
    ...options,
    send: (direction) => {
      sent.push(direction);
      return true;
    },
  });
  return {
    sent,
    feed: (deltaY: number, deltaMode = 0) => accumulator.feed({ deltaY, deltaMode }),
    accumulator,
  };
}

test("像素增量按阈值累积并保留余量，大增量一次发多步，方向反转丢弃旧余量", () => {
  const { sent, feed } = createSink();
  feed(40);
  feed(40);
  assert.deepEqual(sent, []);
  feed(40);
  feed(80); // 余 20px + 80 = 100，再触发一次
  assert.deepEqual(sent, [1, 1]);
  feed(-90); // 反转清零 +80 余量，-90 未达阈值
  feed(-20);
  assert.deepEqual(sent, [1, 1, -1]);
  feed(250);
  assert.deepEqual(sent.slice(3), [1, 1]);
});

test("deltaMode 1 按 19px/行、deltaMode 2 按页高折算像素", () => {
  const lines = createSink();
  lines.feed(5, 1); // 95px 未达阈值
  lines.feed(1, 1); // 114px 触发一次余 14px
  lines.feed(5, 1); // 余 14 + 95 = 109 再触发
  assert.deepEqual(lines.sent, [1, 1]);
  const pages = createSink({ getPageHeightPx: () => 300 });
  pages.feed(1, 2);
  assert.deepEqual(pages.sent, [1, 1, 1]);
});

test("send 返回 false 时清零余量并停止本轮连发，reset 清空余量", () => {
  const sent: number[] = [];
  let failNext = true;
  const accumulator = createWheelAccumulator({
    send: (direction) => {
      if (failNext) return false;
      sent.push(direction);
      return true;
    },
  });
  accumulator.feed({ deltaY: 250 });
  assert.deepEqual(sent, []);
  failNext = false;
  accumulator.feed({ deltaY: 40 });
  accumulator.feed({ deltaY: 40 });
  assert.deepEqual(sent, []);
  accumulator.feed({ deltaY: 90 });
  accumulator.reset();
  accumulator.feed({ deltaY: 90 });
  assert.deepEqual(sent, [1]);
});
