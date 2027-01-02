import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_EVENT, reduceConnectionState } from "../src/stores/connectionStateMachine.ts";
import type { ConnectionEvent, ConnectionState } from "../src/stores/connectionStateMachine.ts";

const state = (
  partial: Partial<ConnectionState> & Pick<ConnectionState, "status">,
): ConnectionState => ({
  latency: "—",
  statusDetail: "",
  error: null,
  ...partial,
});

test("serial redetect runs only while connected and applies results only during detection phase", () => {
  const detectEvent = { type: CONNECTION_EVENT.SERIAL_REDETECT_REQUESTED } as const;
  const okPayload = {
    type: CONNECTION_EVENT.SERIAL_REDETECT_SUCCEEDED,
    payload: { baudRate: 115200, confirmed: true },
  } as const;
  const detecting = reduceConnectionState(state({ status: "connected", phase: null }), detectEvent);
  assert.equal(detecting.phase, "serialBaudDetection");
  const connected = reduceConnectionState(detecting, okPayload);
  assert.deepEqual(
    [
      connected.status,
      connected.phase,
      connected.detectedBaudRate,
      connected.detectedBaudConfirmed,
    ],
    ["connected", null, 115200, true],
  );

  const staleEvents: ConnectionEvent[] = [
    okPayload,
    { type: CONNECTION_EVENT.SERIAL_REDETECT_FAILED, payload: { errorMessage: "late" } },
  ];
  for (const base of [
    state({ status: "closed", phase: null }),
    state({ status: "connecting", phase: "connecting" }),
    state({ status: "connected", phase: null }),
  ]) {
    if (base.status !== "connected")
      assert.strictEqual(reduceConnectionState(base, detectEvent), base);
    for (const event of staleEvents) assert.strictEqual(reduceConnectionState(base, event), base);
  }
});

test("failed state ignores stale terminal events and close, recovering only via OPEN_REQUESTED", () => {
  const failed = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { detail: "Telnet negotiation failed" },
  });
  const stale: ConnectionEvent[] = [
    { type: CONNECTION_EVENT.SESSION_READY },
    { type: CONNECTION_EVENT.SESSION_CLOSED, payload: { detail: "late close" } },
    { type: CONNECTION_EVENT.OPEN_FAILED, payload: { detail: "late open error" } },
    { type: CONNECTION_EVENT.CLOSE_REQUESTED },
  ];
  for (const event of stale) assert.strictEqual(reduceConnectionState(failed, event), failed);

  const connected = reduceConnectionState(
    reduceConnectionState(failed, { type: CONNECTION_EVENT.OPEN_REQUESTED }),
    { type: CONNECTION_EVENT.SESSION_READY },
  );
  assert.equal(connected.status, "connected");
  assert.equal(connected.error, null);
});

test("normal close ignores stale worker failure and close requested keeps offline states unchanged", () => {
  const closed = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { detail: "remote closed" },
  });
  assert.strictEqual(
    reduceConnectionState(closed, {
      type: CONNECTION_EVENT.SESSION_FAILED,
      payload: { detail: "late" },
    }),
    closed,
  );
  assert.strictEqual(
    reduceConnectionState(closed, { type: CONNECTION_EVENT.CLOSE_REQUESTED }),
    closed,
  );
  assert.equal(
    reduceConnectionState(undefined, { type: CONNECTION_EVENT.CLOSE_REQUESTED }).status,
    "idle",
  );

  const disconnecting = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.CLOSE_REQUESTED,
  });
  assert.deepEqual([disconnecting.status, disconnecting.phase], ["disconnecting", "disconnecting"]);
});
