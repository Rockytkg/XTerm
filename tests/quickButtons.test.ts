import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COLOR, normalizeQuickButton } from "../src/utils/quickButtons.ts";
import { expandTerminalEscapes, splitTerminalSendContent } from "../src/utils/terminalEscapes.ts";

test("normalizeQuickButton validates required fields and defaults send/color", () => {
  assert.equal(normalizeQuickButton(null), null);
  assert.equal(normalizeQuickButton({ name: "x" }), null);
  assert.equal(normalizeQuickButton({ id: "a", name: "   " }), null);
  assert.deepEqual(normalizeQuickButton({ id: "a", name: " 重启 " }), {
    id: "a",
    name: "重启",
    type: "send",
    value: "",
    color: DEFAULT_COLOR,
  });
  const script = normalizeQuickButton({
    id: "b",
    name: "部署",
    type: "script",
    value: "s1",
    color: "#ef6b73",
  });
  assert.deepEqual(script, {
    id: "b",
    name: "部署",
    type: "script",
    value: "s1",
    color: "#ef6b73",
  });
});

test("expandTerminalEscapes expands control/hex/unicode sequences and leaves unknown ones", () => {
  assert.equal(expandTerminalEscapes("\\r\\t\\0\\b\\f\\v\\e[31m"), "\r\t\0\b\f\v\x1b[31m");
  assert.equal(expandTerminalEscapes("\\x1b\\u0041\\u{1F600}"), "\x1bA😀");
  assert.equal(expandTerminalEscapes("a\\\\n a\\qb"), "a\\n a\\qb");
  assert.equal(expandTerminalEscapes(undefined), "");
});

test("splitTerminalSendContent splits delays before escape expansion so \\\\d500 stays literal", () => {
  assert.deepEqual(splitTerminalSendContent("enable\\n\\d300\\nconfig"), [
    { type: "text", text: "enable\\n" },
    { type: "delay", ms: 300 },
    { type: "text", text: "\\nconfig" },
  ]);
  assert.deepEqual(splitTerminalSendContent("\\d100\\d200"), [
    { type: "delay", ms: 100 },
    { type: "delay", ms: 200 },
  ]);
  assert.deepEqual(splitTerminalSendContent(""), []);
  assert.deepEqual(splitTerminalSendContent("a\\db"), [{ type: "text", text: "a\\db" }]);
  const [literal] = splitTerminalSendContent("\\\\d500");
  assert.ok(literal?.type === "text" && expandTerminalEscapes(literal.text) === "\\d500");
  assert.deepEqual(splitTerminalSendContent("\\\\\\d250"), [
    { type: "text", text: "\\\\" },
    { type: "delay", ms: 250 },
  ]);
});
