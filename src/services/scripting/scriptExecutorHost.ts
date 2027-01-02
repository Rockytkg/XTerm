import { createLogger } from "../../utils/logger.ts";
import { executeScript } from "./scriptExecutor.ts";
import { deserializeScriptError, serializeScriptError } from "./scriptErrors.ts";
import type { ScriptConsole } from "./scriptConsole.ts";

const hostLogger = createLogger("frontend.scripting.host");

export interface ScriptErrorPayload {
  name?: string;
  message?: string;
  code?: string;
  capability?: string;
}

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
  | {
      type: "result";
      id: number;
      ok: boolean;
      value?: unknown;
      name?: string;
      message?: string;
      code?: string;
      capability?: string;
    };

export type WorkerToMainMessage =
  | { type: "call"; id: number; method: string; args: unknown[] }
  | { type: "done" }
  | ({ type: "error" } & ScriptErrorPayload);

type WorkerResultPayload = Omit<Extract<MainToWorkerMessage, { type: "result" }>, "type" | "id">;

export interface ScriptExecutorHostOptions {
  code: string;
  api: object;
  run: { aborted: boolean };
  scriptConsole: ScriptConsole;
  scriptName?: string;
  hostRuntime: { fail(error: unknown): void };
  formatBlockedMessage: (name: string) => string;
}

export interface ScriptExecutorHostHandle {
  finished: Promise<void>;
  setPaused: (paused: boolean) => void;
  dispose: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function parseMainToWorkerMessage(value: unknown): MainToWorkerMessage | null {
  if (!isRecord(value)) return null;
  if (value.type === "pause") {
    return { type: "pause", paused: value.paused === true };
  }
  if (value.type === "result" && typeof value.id === "number") {
    return {
      type: "result",
      id: value.id,
      ok: value.ok === true,
      value: value.value,
      name: optionalString(value.name),
      message: optionalString(value.message),
      code: optionalString(value.code),
      capability: optionalString(value.capability),
    };
  }
  if (value.type === "start" && typeof value.code === "string" && Array.isArray(value.methods)) {
    return {
      type: "start",
      code: value.code,
      methods: value.methods.filter((method): method is string => typeof method === "string"),
      session: isRecord(value.session) ? value.session : {},
      scriptName: optionalString(value.scriptName) ?? "",
      blockedTemplate: optionalString(value.blockedTemplate) ?? "",
    };
  }
  return null;
}

function parseWorkerToMainMessage(value: unknown): WorkerToMainMessage | null {
  if (!isRecord(value)) return null;
  if (value.type === "call" && typeof value.id === "number" && typeof value.method === "string") {
    return {
      type: "call",
      id: value.id,
      method: value.method,
      args: Array.isArray(value.args) ? value.args : [],
    };
  }
  if (value.type === "done") return { type: "done" };
  if (value.type === "error") {
    return {
      type: "error",
      name: optionalString(value.name),
      message: optionalString(value.message),
      code: optionalString(value.code),
      capability: optionalString(value.capability),
    };
  }
  return null;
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
  // 脚本侧零散异步的失败转发给主运行时，统一走 run 的失败路径。
  exec.failure.catch((error: unknown) => hostRuntime.fail(error));
  return { finished: exec.done, setPaused: exec.setPaused, dispose: exec.dispose };
}

// Worker 执行宿主：脚本主体在独立 Worker 线程运行，主线程仅通过 RPC 提供
// xterm.* 能力。停止脚本 = worker.terminate()，可即时杀死死循环且不会波及
// 界面；Worker 退出后其全部内存由 JS 引擎整体回收。脚本日志在 Worker 线程内
// 直接打印到 Web 控制台，不经消息通道。
function createWorkerHost({
  code,
  api,
  scriptName,
  formatBlockedMessage,
}: ScriptExecutorHostOptions): ScriptExecutorHostHandle {
  const worker = new Worker(new URL("./scriptWorker.ts", import.meta.url), { type: "module" });
  const apiMethods = api as Record<string, unknown>;
  let settled = false;
  let resolveFinished: (value?: void | PromiseLike<void>) => void = () => {};
  let rejectFinished: (reason?: unknown) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });

  function respondResult(id: number, payload: WorkerResultPayload) {
    try {
      worker.postMessage({ type: "result", id, ...payload });
    } catch {
      // 返回值无法结构化克隆（如出现函数句柄）时按调用失败回报，不让主线程抛错。
      try {
        worker.postMessage({
          type: "result",
          id,
          ok: false,
          name: "DataCloneError",
          message: "script api result is not serializable",
        });
      } catch {
        // Worker 已终止：结果无处可去，直接丢弃。
      }
    }
  }

  worker.onmessage = (event: MessageEvent) => {
    const message = parseWorkerToMainMessage(event.data);
    if (!message) return;
    if (message.type === "call") {
      const fn = apiMethods[message.method];
      if (!isCallable(fn)) {
        respondResult(message.id, {
          ok: false,
          name: "Error",
          message: `unknown script api: ${String(message.method)}`,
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
    if (message.type === "done") {
      settled = true;
      resolveFinished();
    } else if (message.type === "error") {
      settled = true;
      rejectFinished(deserializeScriptError(message));
    }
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
      // 方法清单与静态会话数据随启动消息下发；Worker 侧据此生成 RPC 版 xterm 对象。
      methods: Object.keys(apiMethods).filter((key) => key !== "session"),
      session: isRecord(apiMethods.session) ? { ...apiMethods.session } : {},
      // 脚本名随启动消息下发：Worker 线程内直接打印控制台日志时使用。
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
