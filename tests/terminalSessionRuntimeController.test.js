import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalSessionRuntimeController } from "../src/utils/terminal/TerminalSessionRuntimeController.js";

test("initial connection status survives a queued deactivate without a channel", async () => {
  let dropCount = 0;
  const statuses = [];
  const controller = createTerminalSessionRuntimeController({
    drainOutput: () => Promise.resolve(),
    dropOutput: () => {
      dropCount += 1;
    },
    getContext: () => ({
      connectionId: "connection-1",
      connectionStatus: "connecting",
      disposed: false,
      hasActiveConnection: true,
      isForeground: true,
      sessionId: "",
      terminalReady: true,
    }),
    logger: null,
    queueResizeSync: () => {},
    setActiveSessionChannel: () => {},
    transport: { send: () => Promise.resolve() },
    writeStatus: (status) => statuses.push(status),
  });

  controller.syncRuntimeResources();
  controller.handleConnectionStatus("connecting", null);
  await Promise.resolve();

  assert.deepEqual(statuses, ["connecting"]);
  assert.equal(dropCount, 0);
});

test("connected lifecycle status is rendered from workspace state", () => {
  const statuses = [];
  const controller = createTerminalSessionRuntimeController({
    drainOutput: () => Promise.resolve(),
    dropOutput: () => {},
    getContext: () => ({
      connectionId: "connection-1",
      connectionStatus: "connected",
      disposed: false,
      hasActiveConnection: true,
      isForeground: true,
      sessionId: "",
      terminalReady: true,
    }),
    logger: null,
    queueResizeSync: () => {},
    setActiveSessionChannel: () => {},
    transport: { send: () => Promise.resolve() },
    writeStatus: (status) => statuses.push(status),
  });

  controller.handleConnectionStatus("connected", null);

  assert.deepEqual(statuses, ["connected"]);
});

test("non-presentational disconnect states release stale connection progress", () => {
  const released = [];
  const controller = createTerminalSessionRuntimeController({
    drainOutput: () => Promise.resolve(),
    dropOutput: () => {},
    getContext: () => ({
      connectionId: "connection-1",
      disposed: false,
      hasActiveConnection: true,
      isForeground: true,
      sessionId: "",
      terminalReady: true,
    }),
    logger: null,
    queueResizeSync: () => {},
    releaseStatus: () => released.push("release"),
    setActiveSessionChannel: () => {},
    transport: { send: () => Promise.resolve() },
    writeStatus: () => {},
  });

  controller.handleConnectionStatus("disconnecting", "disconnecting");
  controller.handleConnectionStatus("idle", null);

  assert.deepEqual(released, ["release", "release"]);
});

test("terminal input uses one monotonic sequence per active channel", async () => {
  const frames = [];
  const context = {
    connectionId: "connection-1",
    connectionStatus: "connected",
    disposed: false,
    hasActiveConnection: true,
    isForeground: true,
    sessionId: "session-1",
    terminalReady: true,
  };
  const controller = createTerminalSessionRuntimeController({
    drainOutput: () => Promise.resolve(),
    dropOutput: () => {},
    getContext: () => context,
    logger: null,
    queueResizeSync: () => {},
    setActiveSessionChannel: () => {},
    transport: {
      send: (frame) => {
        frames.push(frame);
        return Promise.resolve();
      },
    },
    writeStatus: () => {},
  });
  controller.channel = { sessionId: "session-1", channelId: 7 };

  controller.queueText("\r");
  controller.queueText("show version\r");
  await Promise.resolve();

  assert.deepEqual(
    frames.map(({ inputSequence, data }) => ({ inputSequence, data })),
    [
      { inputSequence: 1, data: "\r" },
      { inputSequence: 2, data: "show version\r" },
    ],
  );
});

test("terminal input is discarded while serial baud detection owns the port", () => {
  const frames = [];
  const controller = createTerminalSessionRuntimeController({
    drainOutput: () => Promise.resolve(),
    dropOutput: () => {},
    getContext: () => ({
      connectionId: "connection-1",
      connectionPhase: "serialBaudDetection",
      connectionStatus: "connected",
      disposed: false,
      hasActiveConnection: true,
      isForeground: true,
      sessionId: "session-1",
      terminalReady: true,
    }),
    logger: null,
    queueResizeSync: () => {},
    setActiveSessionChannel: () => {},
    transport: { send: (frame) => frames.push(frame) },
    writeStatus: () => {},
  });
  controller.channel = { sessionId: "session-1", channelId: 7 };

  controller.queueText("\r");

  assert.deepEqual(frames, []);
});

function runtimeFixture(drainOutput) {
  const frames = [];
  const context = {
    sessionId: "new",
    isForeground: true,
    connectionStatus: "connected",
    terminalReady: true,
  };
  const controller = createTerminalSessionRuntimeController({
    getContext: () => context,
    drainOutput,
    transport: {
      async send(frame) {
        frames.push(frame);
        return { sessionId: context.sessionId, channelId: 3 };
      },
    },
  });
  return { controller, frames, context };
}

test("queued idle cleanup preserves input for a newly connected session", async () => {
  const { controller, frames, context } = runtimeFixture();
  context.sessionId = "";
  const cleanup = controller.deactivate();
  context.sessionId = "new";
  controller.queueText("first");
  await cleanup;
  await controller.activate();
  assert.equal(frames.at(-1).data, "first");
});

test("drain failure after detach releases the channel without retrying the drain", async () => {
  let drains = 0;
  const { controller } = runtimeFixture(async () => {
    if (++drains > 1) throw new Error("renderer gone");
  });
  await controller.activate();
  await controller.deactivate();
  assert.equal(controller.hasActiveChannel(), false);
  assert.equal(drains, 2);
});

test("disposal and suspension immediately stop input before asynchronous detach", async () => {
  const { controller, frames, context } = runtimeFixture();
  await controller.activate();
  context.disposed = true;
  controller.queueText("discard");
  context.disposed = false;
  const suspended = controller.suspendForBackground();
  controller.queueText("discard");
  assert.equal(frames.length, 1);
  await suspended;
});

test("replay failure preserves input order on the attached channel", async () => {
  const { controller, frames } = runtimeFixture(async () => {
    controller.queueText("first");
    throw new Error("replay interrupted");
  });
  assert.equal(await controller.activate(), true);
  controller.queueText("second");
  assert.deepEqual(frames.slice(1).map((frame) => frame.data), ["first", "second"]);
});

test("foreground input cannot overtake keys buffered before a background switch", async () => {
  const { controller, frames, context } = runtimeFixture(() => {
    context.isForeground = false;
  });
  controller.queueText("first");
  await controller.activate();
  context.isForeground = true;
  controller.queueText("second");
  assert.deepEqual(frames.slice(1).map((frame) => frame.data), ["first", "second"]);
});

test("attached input does not wait for replay or a renderer callback", async () => {
  let finish;
  const rendering = new Promise((resolve) => {
    finish = resolve;
  });
  let started;
  const replay = new Promise((resolve) => {
    started = resolve;
  });
  const { controller, frames } = runtimeFixture(() => {
    started();
    return rendering;
  });
  controller.queueText("first");
  await replay;
  controller.queueText("second");
  assert.deepEqual(frames.slice(1).map((frame) => frame.data), ["first", "second"]);
  finish();
  await controller.activate();
});
