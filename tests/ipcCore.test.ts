import assert from "node:assert/strict";
import test from "node:test";
import type { IpcLogger } from "../src/services/ipc/core.ts";
import { setGlobalLogLevel } from "../src/utils/logger.ts";

const { invokeIpc } = await import("../src/services/ipc/core.ts");

function recordingLogger() {
  const contexts: Array<Record<string, unknown> | undefined> = [];
  const entries: Array<{ level: string; args: unknown[] }> = [];
  const logger = Object.fromEntries(
    ["error", "warn", "info", "debug", "trace"].map((level) => [
      level,
      (...args: unknown[]) => entries.push({ level, args }),
    ]),
  ) as unknown as IpcLogger;
  logger.withContext = (context) => (contexts.push(context), logger);
  return { logger, contexts, entries };
}

async function withWindowInvoke<T>(handler: () => unknown, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  globalThis.window = {
    __TAURI_INTERNALS__: { invoke: () => Promise.resolve().then(handler) },
  } as unknown as Window & typeof globalThis;
  try {
    return await fn();
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete (globalThis as { window?: Window }).window;
    setGlobalLogLevel("error");
  }
}

test("invokeIpc skips logger allocation when disabled, logs failure context and reuses logger on success", async () => {
  await withWindowInvoke(
    () => {
      throw new Error("boom");
    },
    async () => {
      setGlobalLogLevel("error");
      const disabled = recordingLogger();
      await assert.rejects(
        invokeIpc(
          "test_command",
          { id: 1 },
          { scope: disabled.logger, level: "info", failureLevel: "info" },
        ),
        /boom/,
      );
      assert.deepEqual([disabled.contexts.length, disabled.entries.length], [0, 0]);
    },
  );

  const original = new Error("denied");
  await withWindowInvoke(
    () => {
      throw original;
    },
    async () => {
      setGlobalLogLevel("info");
      const { logger, contexts, entries } = recordingLogger();
      await assert.rejects(
        invokeIpc(
          "test_fail",
          { id: 7 },
          {
            scope: logger,
            action: "test.fail",
            level: "info",
            requestId: "req-fixed",
            context: { extra: true },
            summarizePayload: (p) => ({ id: (p as { id: number })?.id }),
          },
        ),
        (error) => error === original,
      );
      assert.deepEqual(contexts, [{ requestId: "req-fixed", command: "test_fail", extra: true }]);
      assert.deepEqual(
        entries.map((e) => [e.level, e.args[0]]),
        [["error", "request.failed"]],
      );
      const details = entries[0]!.args[1] as Record<string, unknown>;
      assert.deepEqual(
        [details.action, typeof details.durationMs, details.error, details.payload],
        ["test.fail", "number", original, { id: 7 }],
      );
    },
  );

  await withWindowInvoke(
    () => ({ ok: true }),
    async () => {
      setGlobalLogLevel("warn");
      const { logger, contexts, entries } = recordingLogger();
      const result = await invokeIpc<{ ok: boolean }>("test_run", undefined, {
        scope: logger,
        level: "error",
        successLevel: "warn",
      });
      assert.deepEqual(result, { ok: true });
      assert.equal(contexts.length, 1);
      assert.equal(typeof contexts[0]?.requestId, "string");
      assert.deepEqual(
        entries.map((e) => [e.level, e.args[0]]),
        [
          ["error", "request.start"],
          ["warn", "request.success"],
        ],
      );
    },
  );
});
