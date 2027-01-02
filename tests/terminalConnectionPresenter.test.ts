import assert from "node:assert/strict";
import test from "node:test";
import { TerminalConnectionPresenter } from "../src/utils/terminal/TerminalConnectionPresenter.ts";

test("replay reset 按丢弃视口、重置指纹、回放当前状态的顺序执行；preserveViewport 与普通 reset 不乱发状态", () => {
  const calls: string[] = [];
  const presenter = new TerminalConnectionPresenter({
    resetViewport: () => calls.push("drop"),
    getState: () => ({ status: "connecting", phase: "connecting" }),
    handleStatus: (status, phase) => calls.push(`${status}:${phase}`),
    onConnecting: () => calls.push("presented"),
    resetStatus: () => calls.push("reset"),
  });
  presenter.reset({ replay: true });
  assert.deepEqual(calls, ["drop", "reset", "connecting:connecting", "presented"]);
  calls.length = 0;
  presenter.reset({ preserveViewport: true, replay: true });
  assert.deepEqual(calls, []);
  calls.length = 0;
  presenter.reset();
  assert.deepEqual(calls, ["drop", "reset"]);
});
