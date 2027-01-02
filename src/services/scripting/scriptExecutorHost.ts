import { createLogger } from "../../utils/logger.ts";
import { executeScript } from "./scriptExecutor.ts";
import { deserializeScriptError, serializeScriptError } from "./scriptErrors.ts";
import type { ScriptConsole } from "./scriptConsole.ts";
import type { ScriptHostApi } from "./scriptApi.ts";

const hostLogger = createLogger("frontend.scripting.host");

interface ScriptErrorPayload {
  name?: string;
  message?: string;
  code?: string;
  capability?: string;
}

type WorkerResultPayload = { ok: true; value: unknown } | ({ ok: false } & ScriptErrorPayload);

export type MainToWorkerMessage =
  | {
      type: "start";
      code: string;
      methods: string[];
      session: Record<string, unknown>;
      scriptName: string;
      blockedTemplate: string;
    }
  | { type: "pause"; paused: boolean }
  | ({ type: "result"; id: number } & WorkerResultPayload);

export type WorkerToMainMessage =
  | { type: "call"; id: number; method: string; args: unknown[] }
  | { type: "done" }
  | ({ type: "error" } & ScriptErrorPayload);

export interface ScriptExecutorHostOptions {
  code: string;
  api: ScriptHostApi;
  run: { aborted: boolean };
  scriptConsole: ScriptConsole;
  scriptName?: string;
  hostRuntime: { fail(error: unknown): void };
  formatBlockedMessage: (name: string) => string;
}

interface ScriptExecutorHostHandle {
  finished: Promise<void>;
  setPaused: (paused: boolean) => void;
  dispose: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasOptionalErrorFields(value: Record<string, unknown>): boolean {
  return (
    (value.name === undefined || typeof value.name === "string") &&
    (value.message === undefined || typeof value.message === "string") &&
    (value.code === undefined || typeof value.code === "string") &&
    (value.capability === undefined || typeof value.capability === "string")
  );
}

// 消息来自本应用另一线程的同构发送端，校验通过即原样使用，避免每条 RPC 重建包装对象。
export function isMainToWorkerMessage(value: unknown): value is MainToWorkerMessage {
  if (!isRecord(value)) return false;
  if (value.type === "pause") return typeof value.paused === "boolean";
  if (value.type === "result") {
    if (typeof value.id !== "number" || typeof value.ok !== "boolean") return false;
    return value.ok || hasOptionalErrorFields(value);
  }
  if (value.type !== "start") return false;
  return (
    typeof value.code === "string" &&
    Array.isArray(value.methods) &&
    value.methods.every((method) => typeof method === "string") &&
    isRecord(value.session) &&
    typeof value.scriptName === "string" &&
    typeof value.blockedTemplate === "string"
  );
}

function isWorkerToMainMessage(value: unknown): value is WorkerToMainMessage {
  if (!isRecord(value)) return false;
  if (value.type === "call") {
    return (
      typeof value.id === "number" && typeof value.method === "string" && Array.isArray(value.args)
    );
  }
  if (value.type === "done") return true;
  return value.type === "error" && hasOptionalErrorFields(value);
}

// 直连执行宿主只用于无 Worker 的 Node 测试环境；浏览器中不回退到主线程，
// 避免 Worker 启动失败时用户脚本阻塞界面。两条可用路径共享同一执行内核。
function createDirectHost({
  code,
  api,
  run,
  scriptConsole,
  hostRuntime,
  formatBlockedMessage,
}: ScriptExecutorHostOptions): ScriptExecutorHostHandle {
  const exec = executeScript({
    code,
    scriptConsole,
    abortedState: run,
    formatBlockedMessage,
    createApi: () => api,
  });
  exec.failure.catch((error: unknown) => hostRuntime.fail(error));
  return { finished: exec.done, setPaused: exec.setPaused, dispose: exec.dispose };
}

// Worker 执行宿主：脚本主体在独立 Worker 线程运行，主线程仅通过 RPC 提供 xterm.* 能力。
function createWorkerHost({
  code,
  api,
  scriptName,
  formatBlockedMessage,
}: ScriptExecutorHostOptions): ScriptExecutorHostHandle {
  const worker = new Worker(new URL("./scriptWorker.ts", import.meta.url), { type: "module" });
  const apiMethods = new Map<string, (...args: unknown[]) => unknown>();
  for (const [key, value] of Object.entries(api)) {
    if (key !== "session" && typeof value === "function") {
      apiMethods.set(key, value as (...args: unknown[]) => unknown);
    }
  }
  const session = isRecord(api.session) ? api.session : {};
  let settled = false;
  let resolveFinished: (value?: void | PromiseLike<void>) => void = () => {};
  let rejectFinished: (reason?: unknown) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });

  function respondResult(id: number, payload: WorkerResultPayload) {
    try {
      worker.postMessage({ type: "result", id, ...payload } satisfies MainToWorkerMessage);
    } catch {
      try {
        worker.postMessage({
          type: "result",
          id,
          ok: false,
          name: "DataCloneError",
          message: "script api result is not serializable",
        } satisfies MainToWorkerMessage);
      } catch {
        // Worker 已终止：结果无处可去，直接丢弃。
      }
    }
  }

  worker.onmessage = (event: MessageEvent) => {
    const message: unknown = event.data;
    if (!isWorkerToMainMessage(message)) return;
    if (message.type === "call") {
      const fn = apiMethods.get(message.method);
      if (!fn) {
        respondResult(message.id, {
          ok: false,
          name: "Error",
          message: `unknown script api: ${message.method}`,
        });
        return;
      }
      Promise.resolve()
        .then(() => fn(...message.args))
        .then(
          (value) => respondResult(message.id, { ok: true, value }),
          (error: unknown) =>
            respondResult(message.id, { ok: false, ...serializeScriptError(error) }),
        );
      return;
    }
    if (settled) return;
    settled = true;
    if (message.type === "done") resolveFinished();
    else rejectFinished(deserializeScriptError(message));
  };

  worker.onerror = (event) => {
    if (settled) return;
    settled = true;
    rejectFinished(new Error(event.message || "script worker crashed"));
  };

  try {
    worker.postMessage({
      type: "start",
      code,
      methods: [...apiMethods.keys()],
      session: { ...session },
      scriptName: scriptName ?? "",
      blockedTemplate: formatBlockedMessage("{api}"),
    } satisfies MainToWorkerMessage);
  } catch (error) {
    worker.terminate();
    throw error;
  }

  return {
    finished,
    setPaused: (paused: boolean) => worker.postMessage({ type: "pause", paused }),
    dispose: () => worker.terminate(),
  };
}

export function createScriptExecutorHost(
  options: ScriptExecutorHostOptions,
): ScriptExecutorHostHandle {
  if (typeof Worker === "function") {
    try {
      return createWorkerHost(options);
    } catch (error) {
      hostLogger.error("worker.unavailable", error);
      throw error;
    }
  }
  return createDirectHost(options);
}
