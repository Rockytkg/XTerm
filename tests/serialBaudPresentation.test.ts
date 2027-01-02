import assert from "node:assert/strict";
import test from "node:test";
import { createSerialBaudPresentation } from "../src/utils/terminal/serialBaudPresentation.ts";
import {
  findReusableSerialSession,
  serialConnectionProfileKey,
} from "../src/utils/serialConnectionProfile.ts";

const onError = assert.fail as (error: unknown) => void;

test("serial output waits once per detection, ignores stale flush and unblocks on removal", async () => {
  const flushes: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = [];
  const gate = createSerialBaudPresentation(() => {
    const flush = Promise.withResolvers<unknown>();
    flushes.push(flush);
    return flush.promise;
  }, onError);
  const ready = { status: "connected", detectedBaudRate: 9600 };
  gate.sync("a", ready);
  gate.sync("a", ready);
  const previous = gate.pending;
  gate.sync("a", { ...ready, phase: "serialBaudDetection" });
  await previous;
  const next = gate.pending;
  assert.equal(flushes.length, 1);
  gate.sync("a", { status: "connected", serialBaudError: "failed" });
  flushes[0]!.resolve(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.pending, next);

  flushes[1]!.resolve(undefined);
  await next;
  gate.sync("a", ready);
  assert.equal(gate.pending, null);
  assert.equal(flushes.length, 2);

  // 移除会话时必须立即放行仍在等待的挂起 Promise。
  const removed = createSerialBaudPresentation(assert.fail, onError);
  removed.sync("b", { status: "connected" });
  const blocking = removed.pending;
  assert.ok(blocking);
  removed.sync("", { status: "closed" });
  await blocking;
  assert.equal(removed.pending, null);
});

const profile = { protocol: "serial", serialPort: "COM4", baudRate: "auto", parity: "none" };

test("serial profile key tracks link settings and only reuses matching sessions", () => {
  assert.equal(
    serialConnectionProfileKey({ ...profile, name: "Renamed" }),
    serialConnectionProfileKey(profile),
  );
  assert.notEqual(
    serialConnectionProfileKey({ ...profile, baudRate: 115200 }),
    serialConnectionProfileKey(profile),
  );

  const session = { id: "terminal-1", sessionId: "backend-1" };
  const keys = new Map<string | number, string>([
    [session.id, serialConnectionProfileKey(profile)],
  ]);
  for (const candidate of [session, { ...session, sessionId: "" }]) {
    assert.equal(findReusableSerialSession([candidate], keys, profile), candidate);
    assert.equal(
      findReusableSerialSession([candidate], keys, { ...profile, parity: "even" }),
      undefined,
    );
  }
});
