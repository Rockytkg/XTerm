import assert from "node:assert/strict";
import test from "node:test";
import { gridAxis, gridWindow, covers, columnName } from "../src/components/sftp/gridViewport.ts";

test("滚动行程压缩后仍可定位末行与末列", () => {
  for (const size of [7, 28, 112]) {
    const axis = gridAxis(1048576, size, 609, Infinity);
    assert.equal(axis.end, 1048576);
    assert.equal(axis.offset, 1048576 * size - 609);
    assert.ok(axis.length <= 16000000);
  }
  assert.deepEqual([0, 25, 26, 701, 702, 16383].map(columnName), [
    "A",
    "Z",
    "AA",
    "ZZ",
    "AAA",
    "XFD",
  ]);
});

test("缓冲区复用需要同时覆盖工作表、横向及纵向视口", () => {
  const axis = (scroll: number) => gridAxis(10000, 20, 200, scroll);
  const range = gridWindow(1, axis(200), axis(400));
  assert.ok(covers(range, 1, axis(260), axis(200)));
  assert.ok(!covers(range, 0, axis(200), axis(400)));
  assert.ok(!covers(range, 1, axis(300), axis(400)));
  assert.ok(!covers(range, 1, axis(200), axis(700)));
  assert.equal(axis(-10).first, 0);
  assert.equal(gridAxis(0, 20, 200, 100).end, 0);
});
