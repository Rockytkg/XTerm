import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalSessionRuntimeController } from "../src/utils/terminal/TerminalSessionRuntimeController.ts";
import type {
  TerminalSessionRuntimeContext,
  TerminalSessionRuntimeOptions,
} from "../src/utils/terminal/TerminalSessionRuntimeController.ts";

type WithResolversFn = <T = unknown>() => {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const PromiseConstructorWithResolvers = Promise as unknown as { withResolvers: WithResolversFn };

test("initial connection status survives a queued deactivate without a channel", async () => {
  let dropCount = 0;
  const statuses: string[] = [];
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
  const statuses: string[] = [];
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
  const released: string[] = [];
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
  const frames: Array<Record<string, any>> = [];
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
    frames.map((frame) => frame.data),
    ["\r", "show version\r"],
  );
  assert.equal(frames[1].inputSequence, frames[0].inputSequence + 1);
});

test("terminal input is discarded while serial baud detection owns the port", () => {
  const frames: any[] = [];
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
    transport: {
      send: (frame: unknown) => frames.push(frame),
    } as unknown as TerminalSessionRuntimeOptions["transport"],
    writeStatus: () => {},
  });
  controller.channel = { sessionId: "session-1", channelId: 7 };

  controller.queueText("\r");

  assert.deepEqual(frames, []);
});

function runtimeFixture(drainOutput?: () => unknown) {
  const frames: Array<Record<string, any>> = [];
  const context: TerminalSessionRuntimeContext = {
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
  assert.equal(frames.at(-1)!.data, "first");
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
  assert.deepEqual(
    frames.slice(1).map((frame) => frame.data),
    ["first", "second"],
  );
});

test("foreground input cannot overtake keys buffered before a background switch", async () => {
  const { controller, frames, context } = runtimeFixture(() => {
    context.isForeground = false;
  });
  controller.queueText("first");
  await controller.activate();
  context.isForeground = true;
  controller.queueText("second");
  assert.deepEqual(
    frames.slice(1).map((frame) => frame.data),
    ["first", "second"],
  );
});

test("attached input does not wait for replay or a renderer callback", async () => {
  let finish!: () => void;
  const rendering = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let started!: () => void;
  const replay = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { controller, frames } = runtimeFixture(() => {
    started();
    return rendering;
  });
  controller.queueText("first");
  await replay;
  controller.queueText("second");
  assert.deepEqual(
    frames.slice(1).map((frame) => frame.data),
    ["first", "second"],
  );
  finish();
  await controller.activate();
});

test("presentation replay does not attach and concurrent sync shares a single request", async () => {
  const { controller, context, frames } = runtimeFixture();
  context.hasActiveConnection = true;
  controller.handleConnectionStatus("connected");
  await Promise.resolve();
  assert.equal(frames.length, 0);
  const first = controller.syncRuntimeResources();
  assert.equal(controller.syncRuntimeResources(), first);
  await first;
  assert.deepEqual(
    frames.map((frame) => frame.type),
    ["terminal.attach"],
  );
});

test("pending keystrokes do not turn an attach failure into repeated retries", async () => {
  const { controller, frames } = runtimeFixture();
  let attempts = 0;
  const send = controller.transport.send;
  controller.transport.send = (frame) => {
    if (frame.type === "terminal.attach" && ++attempts === 1) throw new Error("offline");
    return send(frame);
  };
  for (const key of "discard") controller.queueText(key);
  assert.equal(await controller.activate(), false);
  assert.equal(attempts, 1);
  controller.queueText("fresh");
  await controller.activate();
  assert.deepEqual(
    frames.slice(1).map((frame) => frame.data),
    ["fresh"],
  );
});

test("rapid session switches skip obsolete targets and release the original lease once", async () => {
  const { controller, frames, context } = runtimeFixture();
  await controller.activate();
  context.sessionId = "intermediate";
  const skipped = controller.syncRuntimeResources();
  context.sessionId = "final";
  await Promise.all([skipped, controller.syncRuntimeResources()]);
  assert.deepEqual(
    frames.map((frame) => [frame.type, frame.sessionId]),
    [
      ["terminal.attach", "new"],
      ["terminal.detach", "new"],
      ["terminal.attach", "final"],
    ],
  );
});

test("resume during detach preserves input and waits for a fresh subscription", async () => {
  const { controller, frames } = runtimeFixture();
  await controller.activate();
  const detach = PromiseConstructorWithResolvers.withResolvers();
  const send = controller.transport.send;
  controller.transport.send = (frame) => {
    if (frame.type === "terminal.detach") return detach.promise;
    return send(frame);
  };
  const suspend = controller.suspendForBackground();
  await Promise.resolve();
  const resume = controller.resumeFromBackground();
  controller.queueText("x");
  controller.flushPendingInputs();
  assert.equal(frames.length, 1);
  detach.resolve();
  await Promise.all([suspend, resume]);
  assert.deepEqual(
    frames.map((frame) => frame.type),
    ["terminal.attach", "terminal.attach", "terminal.input.text"],
  );
  assert.equal(frames.at(-1)!.data, "x");
});

test("a late attach releases its exact lease before opening the next session", async () => {
  const { controller, context, frames } = runtimeFixture();
  const attach = PromiseConstructorWithResolvers.withResolvers();
  const send = controller.transport.send;
  controller.transport.send = (frame) =>
    frame.type === "terminal.attach" && frame.sessionId === "new" ? attach.promise : send(frame);
  const first = controller.activate();
  await Promise.resolve();
  context.sessionId = "next";
  const second = controller.syncRuntimeResources();
  attach.resolve({ sessionId: "new", channelId: 1, subscriptionId: 42, alreadyActive: true });
  await Promise.all([first, second]);
  assert.equal(frames[0].type, "terminal.detach");
  assert.equal(frames[0].subscriptionId, 42);
  assert.equal(controller.currentChannel()!.sessionId, "next");
});

test("disconnecting preserves tail output and replaying closed only releases the lease once", async () => {
  const { controller, frames, context } = runtimeFixture();
  context.hasActiveConnection = true;
  let releases = 0;
  controller.transport.dropSubscription = () => {
    releases += 1;
  };
  await controller.activate();
  context.connectionStatus = "disconnecting";
  await controller.syncRuntimeResources();
  assert.equal(controller.hasActiveChannel(), true);
  context.connectionStatus = "closed";
  await controller.syncRuntimeResources();
  controller.handleConnectionStatus("closed");
  controller.handleConnectionStatus("closed");
  assert.equal(controller.hasActiveChannel(), false);
  assert.equal(releases, 1);
  assert.equal(frames.length, 1);
});

test("late callbacks cannot write after reattaching with the same channel id", async () => {
  const { controller, frames } = runtimeFixture();
  const data: any[] = [];
  controller.on("session:data", (payload) => data.push(payload.data));
  await controller.activate();
  await controller.deactivate();
  await controller.activate();
  const output = (data: unknown) => ({
    type: "terminal.output",
    payload: { sessionId: "new", channelId: 3, data },
  });
  frames[0].onOutput(output("stale"));
  frames[2].onOutput(output("current"));
  assert.deepEqual(data, ["current"]);
});

test("replacement panel continues input numbering on the same backend channel", async () => {
  const old = runtimeFixture();
  const next = runtimeFixture();
  await old.controller.activate();
  old.controller.queueText("x".repeat(131073));
  await next.controller.activate();
  next.controller.queueText("y");
  assert.equal(next.frames.at(-1)!.inputSequence, old.frames.at(-1)!.inputSequence + 2);
});
