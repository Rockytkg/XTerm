import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_EVENT, reduceConnectionState } from "../src/stores/connectionStateMachine.ts";
import type { ConnectionEvent, ConnectionState } from "../src/stores/connectionStateMachine.ts";

function state(
  partial: Partial<ConnectionState> & Pick<ConnectionState, "status">,
): ConnectionState {
  return { latency: "—", statusDetail: "", error: null, ...partial };
}

test("serial baud detection blocks only for the duration of redetection", () => {
  const detecting = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SERIAL_REDETECT_REQUESTED,
  });

  assert.equal(detecting.status, "connected");
  assert.equal(detecting.phase, "serialBaudDetection");

  const connected = reduceConnectionState(detecting, {
    type: CONNECTION_EVENT.SERIAL_REDETECT_SUCCEEDED,
    payload: { baudRate: 115200, confirmed: true, serialPort: "COM3" },
  });

  assert.equal(connected.status, "connected");
  assert.equal(connected.phase, null);
  assert.equal(connected.detectedBaudRate, 115200);
  assert.equal(connected.detectedBaudConfirmed, true);
});

test("stale serial redetect events cannot revive or overwrite another lifecycle", () => {
  const closed = reduceConnectionState(state({ status: "closed", phase: null }), {
    type: CONNECTION_EVENT.SERIAL_REDETECT_REQUESTED,
  });
  assert.equal(closed.status, "closed");

  const reconnecting = state({ status: "connecting", phase: "connecting" });
  assert.strictEqual(
    reduceConnectionState(reconnecting, {
      type: CONNECTION_EVENT.SERIAL_REDETECT_SUCCEEDED,
      payload: { baudRate: 115200, confirmed: true },
    }),
    reconnecting,
  );

  const connected = state({ status: "connected", phase: null });
  assert.strictEqual(
    reduceConnectionState(connected, {
      type: CONNECTION_EVENT.SERIAL_REDETECT_FAILED,
      payload: { errorMessage: "late probe failure" },
    }),
    connected,
  );
});

test("a Telnet negotiation failure is not downgraded by a later close event", () => {
  const failed = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { detail: "Telnet negotiation failed" },
  });
  const closed = reduceConnectionState(failed, {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { detail: "Telnet connection closed by remote host" },
  });

  assert.equal(closed.status, "failed");
  assert.equal(closed.statusDetail, "Telnet negotiation failed");
});

test("a final lifecycle state ignores every stale terminal event until reconnect", () => {
  const failed = reduceConnectionState(state({ status: "connecting", phase: "connecting" }), {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { detail: "SSH transport write failed" },
  });

  const events: ConnectionEvent[] = [
    { type: CONNECTION_EVENT.SESSION_READY },
    { type: CONNECTION_EVENT.SESSION_CLOSED, payload: { detail: "late close" } },
    {
      type: CONNECTION_EVENT.OPEN_FAILED,
      payload: { error: { code: "late_open_error", detail: "late open error" } },
    },
  ] as ConnectionEvent[];

  for (const event of events) {
    assert.strictEqual(reduceConnectionState(failed, event), failed);
  }

  const reconnecting = reduceConnectionState(failed, { type: CONNECTION_EVENT.OPEN_REQUESTED });
  const connected = reduceConnectionState(reconnecting, {
    type: CONNECTION_EVENT.SESSION_READY,
  });
  assert.equal(connected.status, "connected");
  assert.equal(connected.error, null);
});

test("a normal close is not upgraded to failure by a stale worker event", () => {
  const closed = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { detail: "remote closed" },
  });
  const staleFailure = reduceConnectionState(closed, {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { detail: "event channel disconnected" },
  });

  assert.strictEqual(staleFailure, closed);
  assert.equal(staleFailure.status, "closed");
});

test("closing an offline session does not flash a disconnecting (warning) state", () => {
  const failed = reduceConnectionState(state({ status: "connecting", phase: "connecting" }), {
    type: CONNECTION_EVENT.SESSION_FAILED,
    payload: { detail: "SSH transport write failed" },
  });
  assert.strictEqual(
    reduceConnectionState(failed, { type: CONNECTION_EVENT.CLOSE_REQUESTED }),
    failed,
  );

  const closed = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.SESSION_CLOSED,
    payload: { detail: "remote closed" },
  });
  assert.strictEqual(
    reduceConnectionState(closed, { type: CONNECTION_EVENT.CLOSE_REQUESTED }),
    closed,
  );

  const idle = reduceConnectionState(undefined, { type: CONNECTION_EVENT.CLOSE_REQUESTED });
  assert.equal(idle.status, "idle");
});

test("closing a live session still transitions through disconnecting", () => {
  const disconnecting = reduceConnectionState(state({ status: "connected", phase: null }), {
    type: CONNECTION_EVENT.CLOSE_REQUESTED,
  });
  assert.equal(disconnecting.status, "disconnecting");
  assert.equal(disconnecting.phase, "disconnecting");
});
