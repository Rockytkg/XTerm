import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "vite";

// 直接加载 pnpm 补丁后的上游实现。Vite 在内存中处理 xterm 的参数装饰器。
const [{ output }] = await build({
  configFile: false,
  logLevel: "silent",
  oxc: { decorator: { legacy: true } },
  build: {
    write: false,
    lib: {
      entry: "node_modules/@xterm/xterm/src/browser/input/CompositionHelper.ts",
      formats: ["es"],
    },
  },
});
const { CompositionHelper } = await import(
  "data:text/javascript;base64," + Buffer.from(output[0].code).toString("base64")
);

function setup(t) {
  const sent = [];
  const input = { value: "", style: {} };
  const view = {
    style: {},
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ width: 32, height: 16 }),
  };
  const buffer = { x: 0, y: 0, ybase: 0, ydisp: 0 };
  const helper = new CompositionHelper(
    input,
    view,
    { buffer, cols: 80, rows: 24 },
    { rawOptions: {} },
    { triggerDataEvent: (text) => sent.push(text) },
    { dimensions: { css: { cell: { width: 8, height: 16 } } } },
  );
  t.after(() => helper.reset());
  function commit(text) {
    helper.compositionstart();
    helper.compositionupdate({ data: text });
    input.value += text;
    helper.compositionend();
  }
  return { helper, input, view, buffer, sent, commit };
}

test("TUI 重绘和后续拼音更新不改变本次组合起点", (t) => {
  const { helper, input, view, buffer } = setup(t);
  helper.compositionstart({ x: 8, y: 19 });
  helper.compositionupdate({ data: "n" });
  buffer.x = 2;
  buffer.y = 1;
  helper.compositionupdate({ data: "ni" });
  for (const { style } of [input, view]) {
    assert.equal(style.left, "64px");
    assert.equal(style.top, "304px");
  }
  helper.compositionend();
  helper.compositionstart();
  helper.compositionupdate({ data: "h" });
  assert.equal(view.style.top, "16px");
});

test("同一轮选词后立即回车或失焦，文字只提交一次", async (t) => {
  const { helper, commit, input, sent } = setup(t);
  commit("你");
  assert.equal(helper.keydown({ keyCode: 13 }), true);
  assert.deepEqual(sent, ["你"]);
  input.value = "";
  commit("好");
  helper.handleBlur();
  input.value = "";
  await delay(0);
  assert.deepEqual(sent, ["你", "好"]);
});

test("连续选词保留每次提交边界，重置后不向新会话发送残留输入", async (t) => {
  const { helper, commit, sent } = setup(t);
  commit("中");
  commit("文");
  await delay(0);
  assert.deepEqual(sent, ["中", "文"]);
  commit("旧");
  helper.reset();
  await delay(0);
  assert.deepEqual(sent, ["中", "文"]);
});
