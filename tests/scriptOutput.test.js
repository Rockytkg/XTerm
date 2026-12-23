import assert from "node:assert/strict";
import test from "node:test";
import { createOutputFilter } from "../src/services/scripting/scriptOutput.js";
import { validateScriptFields } from "../src/services/scripting/formValidation.js";

test("提示符跨颜色码和多个标题序列时不丢失中间文本", () => {
  const raw = "路由\x1b[31m器\x1b[0m\x1b]0;one\x1b\\#\x1b]0;two\x1b\\>\x1b]2;title\x07";
  for (let i = 0; i <= raw.length; i++) {
    const filter = createOutputFilter();
    assert.equal(filter(raw.slice(0, i)) + filter(raw.slice(i)), "路由器#>");
  }
  assert.equal([...raw].map(createOutputFilter()).join(""), "路由器#>");
});

test("反复提交表单保持正则校验一致并拒绝无限数值", () => {
  const pattern = /abc/g;
  const fields = [
    { key: "name", pattern },
    { key: "n", type: "number" },
  ];
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(validateScriptFields(fields, { name: "abc", n: "1e999" }), {
      n: "invalidNumber",
    });
  }
  assert.equal(pattern.lastIndex, 0);
});
