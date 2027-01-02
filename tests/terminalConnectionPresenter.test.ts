import assert from "node:assert/strict";
import test from "node:test";
import { TerminalConnectionPresenter } from "../src/utils/terminal/TerminalConnectionPresenter.ts";

test("reset invalidates discarded output before replaying the current status", () => {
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
});

test("an ordinary reset does not invent an optimistic connection state", () => {
  const statuses: string[] = [];
  const presenter = new TerminalConnectionPresenter({
    resetViewport() {},
    getState: () => ({ status: "failed" }),
    handleStatus: (status) => statuses.push(status),
    resetStatus() {},
  });

  presenter.reset();

  assert.deepEqual(statuses, []);
});

test("a preserved backend session transition cannot discard a queued failure presentation", () => {
  const calls: string[] = [];
  const presenter = new TerminalConnectionPresenter({
    resetViewport: () => calls.push("drop"),
    getState: () => ({ status: "failed", phase: null }),
    handleStatus: (status) => calls.push(status),
    resetStatus: () => calls.push("reset"),
  });

  presenter.reset({ preserveViewport: true, replay: true });

  assert.deepEqual(calls, []);
});
