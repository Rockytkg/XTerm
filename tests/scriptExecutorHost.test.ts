import assert from "node:assert/strict";
import test from "node:test";
import { createScriptExecutorHost } from "../src/services/scripting/scriptExecutorHost.ts";
import type { ScriptExecutorHostOptions } from "../src/services/scripting/scriptExecutorHost.ts";

function withWorker<T>(workerClass: unknown, callback: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    writable: true,
    value: workerClass,
  });
  try {
    return callback();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "Worker", descriptor);
    else delete (globalThis as unknown as { Worker?: unknown }).Worker;
  }
}

const hostOptions = () =>
  ({
    code: `xterm.log("executed");`,
    api: { log() {}, session: {} },
    run: { aborted: false },
    hostRuntime: { fail() {} },
    formatBlockedMessage: (name: string) => name,
  }) as unknown as ScriptExecutorHostOptions;

test("Worker 构造或启动消息失败直接抛错且终止半成品 Worker，不回退主线程", () => {
  withWorker(
    class {
      constructor() {
        throw new Error("worker creation denied");
      }
    },
    () => {
      assert.throws(() => createScriptExecutorHost(hostOptions()), /worker creation denied/);
    },
  );
  let terminated = false;
  withWorker(
    class {
      postMessage() {
        throw new Error("message clone failed");
      }
      terminate() {
        terminated = true;
      }
    },
    () => {
      assert.throws(() => createScriptExecutorHost(hostOptions()), /message clone failed/);
    },
  );
  assert.equal(terminated, true);
});

test("worker host dispatches RPC results and ignores malformed calls", async () => {
  class FakeWorker {
    static instance: FakeWorker | null = null;
    posted: Array<Record<string, unknown>> = [];
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(..._args: unknown[]) {
      FakeWorker.instance = this;
    }
    postMessage(message: Record<string, unknown>) {
      this.posted.push(message);
    }
    terminate() {}
    emit(data: unknown) {
      this.onmessage?.({ data });
    }
  }
  const host = withWorker(FakeWorker, () =>
    createScriptExecutorHost({
      ...hostOptions(),
      code: "",
      api: { session: {}, echo: (v: unknown) => v },
    } as unknown as ScriptExecutorHostOptions),
  );
  const worker = FakeWorker.instance!;
  assert.deepEqual(worker.posted[0], {
    type: "start",
    code: "",
    methods: ["echo"],
    session: {},
    scriptName: "",
    blockedTemplate: "{api}",
  });
  worker.emit({ type: "call", id: 1, method: "echo", args: "bad" });
  worker.emit({ type: "call", id: 2, method: "echo", args: ["ok"] });
  worker.emit({ type: "call", id: 3, method: "missing", args: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const byId = new Map(worker.posted.filter((m) => m.type === "result").map((m) => [m.id, m]));
  assert.equal(byId.size, 2);
  assert.deepEqual(byId.get(2), { type: "result", id: 2, ok: true, value: "ok" });
  assert.equal(byId.get(3)?.ok, false);
  worker.emit({ type: "done" });
  await host.finished;
});
