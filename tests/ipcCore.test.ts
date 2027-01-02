import assert from "node:assert/strict";
import test from "node:test";
import type { IpcLogger } from "../src/services/ipc/core.ts";
import { setGlobalLogLevel } from "../src/utils/logger.ts";

const { invokeIpc } = await import("../src/services/ipc/core.ts");

function setupWindowInvoke(handler: (cmd: string, args?: unknown) => unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: Array<{ cmd: string; args: unknown }> = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: unknown) => {
        if (!cmd.startsWith("plugin:")) calls.push({ cmd, args });
        return Promise.resolve(handler(cmd, args));
      },
    },
  } as unknown as Window & typeof globalThis;
  return () => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete (globalThis as { window?: Window }).window;
  };
}

function recordingLogger() {
  const contexts: Array<Record<string, unknown> | undefined> = [];
  const entries: Array<{ level: string; args: unknown[] }> = [];
  const logger: IpcLogger = {
    withContext(context) {
      contexts.push(context);
      return logger;
    },
    error(...args) {
      entries.push({ level: "error", args });
    },
    warn(...args) {
      entries.push({ level: "warn", args });
    },
    info(...args) {
      entries.push({ level: "info", args });
    },
    debug(...args) {
      entries.push({ level: "debug", args });
    },
    trace(...args) {
      entries.push({ level: "trace", args });
    },
  };
  return { logger, contexts, entries };
}

test("invokeIpc skips logger and context allocation when start/success/failure are disabled", async () => {
  setGlobalLogLevel("error");
  const restore = setupWindowInvoke(() => {
    throw new Error("boom");
  });
  const { logger, contexts, entries } = recordingLogger();
  try {
    await assert.rejects(
      invokeIpc(
        "test_command",
        { id: 1 },
        {
          scope: logger,
          level: "info",
          successLevel: "info",
          failureLevel: "info",
        },
      ),
      /boom/,
    );
    assert.equal(contexts.length, 0);
    assert.equal(entries.length, 0);
  } finally {
    restore();
  }
});

test("invokeIpc fast path still reports failure with action/durationMs/error/payload", async () => {
  setGlobalLogLevel("error");
  const failure = new Error("denied");
  const restore = setupWindowInvoke((cmd) => {
    if (cmd === "test_fail") throw failure;
    return {};
  });
  const { logger, contexts, entries } = recordingLogger();
  try {
    await assert.rejects(
      invokeIpc(
        "test_fail",
        { id: 7 },
        {
          scope: logger,
          action: "test.fail",
          level: "info",
          successLevel: "info",
          requestId: "req-fixed",
          context: { extra: true },
          summarizePayload: (payload) => ({ id: payload?.id }),
        },
      ),
      (error) => error === failure,
    );
    assert.equal(contexts.length, 1);
    assert.deepEqual(contexts[0], {
      requestId: "req-fixed",
      command: "test_fail",
      extra: true,
    });
    assert.equal(entries.length, 1);
    const [event, details] = entries[0]!.args as [
      string,
      { action: string; durationMs: number; error: unknown; payload: unknown },
    ];
    assert.equal(event, "request.failed");
    assert.equal(entries[0]!.level, "error");
    assert.equal(details.action, "test.fail");
    assert.equal(typeof details.durationMs, "number");
    assert.equal(details.error, failure);
    assert.deepEqual(details.payload, { id: 7 });
  } finally {
    restore();
  }
});

test("invokeIpc reuses one contextual logger for start and success when enabled", async () => {
  setGlobalLogLevel("warn");
  const restore = setupWindowInvoke(() => ({ ok: true }));
  const { logger, contexts, entries } = recordingLogger();
  try {
    const result = await invokeIpc<{ ok: boolean }>("test_run", undefined, {
      scope: logger,
      level: "error",
      successLevel: "warn",
      failureLevel: "info",
    });
    assert.deepEqual(result, { ok: true });
    assert.equal(contexts.length, 1);
    assert.equal(typeof contexts[0]?.requestId, "string");
    assert.deepEqual(
      entries.map((entry) => [entry.level, entry.args[0]]),
      [
        ["error", "request.start"],
        ["warn", "request.success"],
      ],
    );
  } finally {
    setGlobalLogLevel("error");
    restore();
  }
});
