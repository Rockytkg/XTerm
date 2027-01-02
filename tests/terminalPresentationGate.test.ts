import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalPresentationGate } from "../src/stores/terminalPresentationGate.ts";

test("连接呈现门控：ready 放行、无挂载超时兜底、cancel 取消且新 wait 取代旧 wait、空 id 拒绝", async () => {
  const gate = createTerminalPresentationGate({ timeoutMs: 20 });
  const pending = gate.wait("s1");
  assert.equal(gate.ready("s1"), true);
  assert.equal(await pending, "ready");
  const cancelled = gate.wait("s2");
  assert.equal(gate.cancel("s2"), true);
  assert.equal(await cancelled, "cancelled");
  const superseded = gate.wait("s3");
  const replacement = gate.wait("s3");
  assert.equal(await superseded, "superseded");
  gate.dispose();
  assert.equal(await replacement, "cancelled");
  assert.equal(await gate.wait(""), "invalid");
  assert.equal(await gate.wait("never-mounted"), "timeout");
});
