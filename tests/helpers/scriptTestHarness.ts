import {
  SCRIPT_RUN_STATUS,
  startScript,
  stopScript,
} from "../../src/services/scripting/scriptRunner.ts";
import {
  publishTerminalOutput,
  registerScriptBridge,
} from "../../src/services/scripting/bridges.ts";
import { captureScriptConsole } from "./scriptConsoleCapture.ts";

export const settle = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createFakeBridge() {
  const listeners = new Set<(data: string) => void>();
  return {
    sent: [] as string[],
    bufferText: "",
    onSend: undefined as ((data: string) => void) | undefined,
    send(data: string) {
      this.sent.push(data);
      this.onSend?.(data);
      return true;
    },
    getScreenText: () => "",
    getBufferText() {
      return this.bufferText;
    },
    getBufferLines() {
      const text = this.bufferText.replace(/\n+$/, "");
      return text ? text.split("\n") : [];
    },
    notifyOutput(data: string) {
      for (const listener of [...listeners]) listener(data);
    },
    onOutput(listener: (data: string) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type FakeBridge = ReturnType<typeof createFakeBridge>;

let sessionSeq = 0;

export async function withScriptSession<T>(
  fn: (session: {
    target: string;
    bridge: FakeBridge;
    lines: string[];
    start: (code: string, context?: Record<string, unknown>) => ReturnType<typeof startScript>;
    run: (
      code: string,
      context?: Record<string, unknown>,
    ) => Promise<{ status: string; error: string }>;
    publish: (data: string) => void;
    feed: (chunks: string[], intervalMs?: number) => Promise<void>;
  }) => Promise<T>,
  target = `script-session-${++sessionSeq}`,
): Promise<T> {
  const bridge = createFakeBridge();
  const capture = captureScriptConsole();
  const unregister = registerScriptBridge(target, bridge);
  const handles: Array<ReturnType<typeof startScript>> = [];
  const publish = (data: string) => publishTerminalOutput(target, data);
  const session = {
    target,
    bridge,
    lines: capture.lines,
    start(code: string, context: Record<string, unknown> = {}) {
      const handle = startScript(
        { code },
        { targetSessionId: target, targetLabel: "Test", ...context },
      );
      handles.push(handle);
      return handle;
    },
    run(code: string, context: Record<string, unknown> = {}) {
      return session.start(code, context).finished;
    },
    publish,
    async feed(chunks: string[], intervalMs = 15) {
      await settle(intervalMs);
      for (const [index, chunk] of chunks.entries()) {
        if (index > 0) await settle(intervalMs);
        publish(chunk);
      }
    },
  };
  try {
    return await fn(session);
  } finally {
    for (const { run } of handles) {
      if (run.status !== SCRIPT_RUN_STATUS.DONE && run.status !== SCRIPT_RUN_STATUS.ERROR) {
        stopScript(run.runId);
      }
    }
    capture.restore();
    unregister();
  }
}
