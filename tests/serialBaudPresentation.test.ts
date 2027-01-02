import assert from "node:assert/strict";
import test from "node:test";
import { createSerialBaudPresentation } from "../src/utils/terminal/serialBaudPresentation.ts";

interface FlushControl {
  promise: Promise<unknown>;
  resolve: () => void;
}

test("serial output waits once per detection and never reuses a stale flush", async () => {
  const flushes: FlushControl[] = [];
  const gate = createSerialBaudPresentation(
    () => {
      const flush = (Promise as unknown as { withResolvers(): FlushControl }).withResolvers();
      flushes.push(flush);
      return flush.promise;
    },
    assert.fail as (error: unknown) => void,
  );
  const ready = { status: "connected", detectedBaudRate: 9600 };
  gate.sync("a", ready);
  gate.sync("a", ready);
  const previous = gate.pending;
  gate.sync("a", { ...ready, phase: "serialBaudDetection" });
  await previous;
  const next = gate.pending;
  assert.equal(flushes.length, 1);
  gate.sync("a", { status: "connected", serialBaudError: "failed" });
  flushes[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.pending, next);
  flushes[1].resolve();
  await next;
  gate.sync("a", ready);
  assert.equal(gate.pending, null);
  assert.equal(flushes.length, 2);
});

test("removing a serial session unblocks output during baud detection", async () => {
  const gate = createSerialBaudPresentation(assert.fail, assert.fail as (error: unknown) => void);
  gate.sync("a", { status: "connected" });
  const pending = gate.pending;
  assert.ok(pending);
  gate.sync("", { status: "closed" });
  await pending;
  assert.equal(gate.pending, null);
});
