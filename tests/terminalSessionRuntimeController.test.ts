import assert from "node:assert/strict";
import test from "node:test";
import { TerminalSessionRuntimeController } from "../src/utils/terminal/TerminalSessionRuntimeController.ts";
import type { TerminalSessionRuntimeContext } from "../src/utils/terminal/TerminalSessionRuntimeController.ts";

function runtimeFixture(
  drainOutput?: () => unknown,
  contextOverrides: Partial<TerminalSessionRuntimeContext> = {},
) {
  const frames: Array<Record<string, any>> = [];
  const inputTexts: string[] = [];
  const statuses: string[] = [];
  const released: string[] = [];
  let dropCount = 0;
  const context: TerminalSessionRuntimeContext = {
    sessionId: "new",
    isForeground: true,
    connectionStatus: "connected",
    terminalReady: true,
    ...contextOverrides,
  };
  const controller = new TerminalSessionRuntimeController({
    getContext: () => context,
    drainOutput,
    dropOutput: () => void dropCount++,
    releaseStatus: () => void released.push("release"),
    transport: {
      async send(frame) {
        frames.push(frame);
        if (frame.type === "terminal.input.text") inputTexts.push(frame.data);
        return { sessionId: context.sessionId, channelId: 3 };
      },
    },
    writeStatus: (status: string) => void statuses.push(status),
  });
  return {
    controller,
    frames,
    context,
    statuses,
    released,
    inputTexts,
    types: () => frames.map((f) => f.type),
    dropCount: () => dropCount,
  };
}

test("生命周期状态映射与 disconnecting/idle 释放进度，未建通道的 deactivate 不 drop 输出", async () => {
  const { controller, statuses, released, dropCount } = runtimeFixture(undefined, {
    sessionId: "",
    connectionStatus: "connecting",
    hasActiveConnection: true,
  });
  controller.syncRuntimeResources();
  controller.handleConnectionStatus("connecting", null);
  await Promise.resolve();
  assert.deepEqual(statuses, ["connecting"]);
  assert.equal(dropCount(), 0);
  controller.handleConnectionStatus("connected");
  controller.handleConnectionStatus("connecting", "hostKeyChallenge");
  controller.handleConnectionStatus("disconnecting", "disconnecting");
  controller.handleConnectionStatus("idle", null);
  assert.deepEqual(statuses, ["connecting", "connected", "hostKeyConfirmation"]);
  assert.deepEqual(released, ["release", "release"]);
});

test("terminal input 单调序号递增，串口波特率检测阶段输入被丢弃", async () => {
  const { controller, frames, inputTexts, context } = runtimeFixture(undefined, {
    connectionPhase: "serialBaudDetection",
  });
  controller.channel = { sessionId: "new", channelId: 7 };
  controller.queueText("\r");
  assert.deepEqual(inputTexts, []);
  context.connectionPhase = null;
  controller.queueText("\r");
  controller.queueText("show version\r");
  await Promise.resolve();
  assert.deepEqual(inputTexts, ["\r", "show version\r"]);
  const seqs = frames.filter((f) => f.type === "terminal.input.text").map((f) => f.inputSequence);
  assert.equal(seqs[1], seqs[0] + 1);
});

test("drain failure after detach releases the channel without retrying the drain", async () => {
  let drains = 0;
  const { controller } = runtimeFixture(async () => {
    if (++drains > 1) throw new Error("renderer gone");
  });
  await controller.activate();
  await controller.deactivate();
  assert.equal(controller.currentChannel(), null);
  assert.equal(drains, 2);
});

test("disposal and suspension immediately stop input and activation before async detach finishes", async () => {
  const { controller, frames, context, types } = runtimeFixture();
  await controller.activate();
  context.disposed = true;
  controller.queueText("discard");
  context.disposed = false;
  const suspended = controller.suspendForBackground();
  controller.queueText("discard");
  assert.equal(frames.length, 1);
  await suspended;
  assert.equal(await controller.activate(), false);
  assert.deepEqual(types(), ["terminal.attach", "terminal.detach"]);
});

test("replay failure preserves input order on the attached channel", async () => {
  const h = runtimeFixture();
  h.controller.drainOutput = async () => {
    h.controller.queueText("first");
    throw new Error("replay interrupted");
  };
  assert.equal(await h.controller.activate(), true);
  h.controller.queueText("second");
  assert.deepEqual(h.inputTexts, ["first", "second"]);
});

test("foreground input cannot overtake keys buffered before a background switch", async () => {
  let h!: ReturnType<typeof runtimeFixture>;
  h = runtimeFixture(() => {
    h.context.isForeground = false;
  });
  h.controller.queueText("first");
  await h.controller.activate();
  h.context.isForeground = true;
  h.controller.queueText("second");
  assert.deepEqual(h.inputTexts, ["first", "second"]);
});

test("attached input does not wait for replay or a renderer callback", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { controller, inputTexts } = runtimeFixture(() => {
    started.resolve();
    return gate.promise;
  });
  controller.queueText("first");
  await started.promise;
  controller.queueText("second");
  assert.deepEqual(inputTexts, ["first", "second"]);
  gate.resolve();
  await controller.activate();
});

test("presentation replay does not attach and concurrent sync shares a single request", async () => {
  const { controller, context, frames, types } = runtimeFixture();
  context.hasActiveConnection = true;
  controller.handleConnectionStatus("connected");
  await Promise.resolve();
  assert.equal(frames.length, 0);
  const first = controller.syncRuntimeResources();
  assert.equal(controller.syncRuntimeResources(), first);
  await first;
  assert.deepEqual(types(), ["terminal.attach"]);
});

test("pending keystrokes do not turn an attach failure into repeated retries", async () => {
  const { controller, inputTexts } = runtimeFixture();
  let attempts = 0;
  const send = controller.transport.send;
  controller.transport.send = (frame: any) => {
    if (frame.type === "terminal.attach" && ++attempts === 1) throw new Error("offline");
    return send(frame);
  };
  for (const key of "discard") controller.queueText(key);
  assert.equal(await controller.activate(), false);
  assert.equal(attempts, 1);
  controller.queueText("fresh");
  await controller.activate();
  assert.deepEqual(inputTexts, ["fresh"]);
});

test("rapid session switches skip obsolete targets and release the original lease once", async () => {
  const { controller, frames, context } = runtimeFixture();
  await controller.activate();
  context.sessionId = "intermediate";
  const skipped = controller.syncRuntimeResources();
  context.sessionId = "final";
  await Promise.all([skipped, controller.syncRuntimeResources()]);
  assert.deepEqual(
    frames.map((f) => [f.type, f.sessionId]),
    [
      ["terminal.attach", "new"],
      ["terminal.detach", "new"],
      ["terminal.attach", "final"],
    ],
  );
});

test("resume during detach preserves input and waits for a fresh subscription", async () => {
  const { controller, frames, types } = runtimeFixture();
  await controller.activate();
  const detach = Promise.withResolvers<void>();
  const send = controller.transport.send;
  controller.transport.send = (frame: any) =>
    frame.type === "terminal.detach" ? detach.promise : send(frame);
  const suspend = controller.suspendForBackground();
  await Promise.resolve();
  const resume = controller.resumeFromBackground();
  controller.queueText("x");
  controller.flushPendingInputs();
  assert.equal(frames.length, 1);
  detach.resolve();
  await Promise.all([suspend, resume]);
  assert.deepEqual(types(), ["terminal.attach", "terminal.attach", "terminal.input.text"]);
  assert.equal(frames.at(-1)!.data, "x");
});

test("a late attach releases its exact lease before opening the next session", async () => {
  const { controller, context, frames } = runtimeFixture();
  const attach = Promise.withResolvers<any>();
  const send = controller.transport.send;
  controller.transport.send = (frame: any) =>
    frame.type === "terminal.attach" && frame.sessionId === "new" ? attach.promise : send(frame);
  const first = controller.activate();
  await Promise.resolve();
  context.sessionId = "next";
  const second = controller.syncRuntimeResources();
  attach.resolve({ sessionId: "new", channelId: 1, subscriptionId: 42, alreadyActive: true });
  await Promise.all([first, second]);
  assert.deepEqual(
    [frames[0].type, frames[0].subscriptionId, controller.currentChannel()!.sessionId],
    ["terminal.detach", 42, "next"],
  );
});

test("disconnecting preserves tail output and replaying closed only releases the lease once", async () => {
  const { controller, frames, context } = runtimeFixture();
  context.hasActiveConnection = true;
  let releases = 0;
  controller.transport.dropSubscription = () => void releases++;
  await controller.activate();
  context.connectionStatus = "disconnecting";
  await controller.syncRuntimeResources();
  assert.ok(controller.currentChannel());
  context.connectionStatus = "closed";
  await controller.syncRuntimeResources();
  controller.handleConnectionStatus("closed");
  controller.handleConnectionStatus("closed");
  assert.deepEqual([controller.currentChannel(), releases, frames.length], [null, 1, 1]);
});

test("late callbacks cannot write after reattaching with the same channel id", async () => {
  const { controller, frames } = runtimeFixture();
  const data: unknown[] = [];
  controller.on("session:data", (payload) => data.push(payload.data));
  await controller.activate();
  await controller.deactivate();
  await controller.activate();
  const output = (text: unknown) => ({
    type: "terminal.output",
    payload: { sessionId: "new", channelId: 3, data: text },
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
