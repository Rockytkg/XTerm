import assert from "node:assert/strict";
import test from "node:test";
import { createScriptExecutorHost } from "../src/services/scripting/scriptExecutorHost.ts";
import type { ScriptExecutorHostOptions } from "../src/services/scripting/scriptExecutorHost.ts";

function withWorker(workerClass: unknown, callback: () => void) {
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

function hostOptions() {
  return {
    code: `xterm.log("executed");`,
    api: { log() {}, session: {} },
    run: { aborted: false },
    log() {},
    hostRuntime: { fail() {} },
    formatBlockedMessage: (name: string) => name,
  };
}

test("Worker construction failure does not fall back to main-thread script execution", () => {
  withWorker(
    class {
      constructor() {
        throw new Error("worker creation denied");
      }
    },
    () => {
      assert.throws(
        () => createScriptExecutorHost(hostOptions() as unknown as ScriptExecutorHostOptions),
        /worker creation denied/,
      );
    },
  );
});

test("Worker startup message failure terminates the partially created Worker", () => {
  let terminated = false;
  withWorker(
    class {
      constructor() {}
      postMessage() {
        throw new Error("message clone failed");
      }
      terminate() {
        terminated = true;
      }
    },
    () => {
      assert.throws(
        () => createScriptExecutorHost(hostOptions() as unknown as ScriptExecutorHostOptions),
        /message clone failed/,
      );
    },
  );
  assert.equal(terminated, true);
});

test("worker host dispatches discriminated RPC results and ignores malformed calls", async () => {
  class FakeWorker {
    static instance: FakeWorker | null = null;
    posted: Array<Record<string, unknown>> = [];
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;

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

  await withWorker(FakeWorker, async () => {
    const host = createScriptExecutorHost({
      code: "",
      api: { session: {}, echo: (value: unknown) => value },
      run: { aborted: false },
      scriptConsole: { log() {} },
      hostRuntime: { fail() {} },
      formatBlockedMessage: (name: string) => name,
    } as unknown as ScriptExecutorHostOptions);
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

    const results = worker.posted.filter((message) => message.type === "result");
    assert.equal(results.length, 2);
    const byId = new Map(results.map((message) => [message.id, message]));
    assert.deepEqual(byId.get(2), { type: "result", id: 2, ok: true, value: "ok" });
    assert.equal(byId.get(3)?.ok, false);

    worker.emit({ type: "done" });
    await host.finished;
  });
});
