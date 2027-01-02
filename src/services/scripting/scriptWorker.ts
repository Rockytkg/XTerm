import { executeScript, type ScriptRuntimeHandle } from "./scriptExecutor.ts";
import { deserializeScriptError, serializeScriptError } from "./scriptErrors.ts";
import { createScriptConsole } from "./scriptConsole.ts";
import {
  parseMainToWorkerMessage,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from "./scriptExecutorHost.ts";

// 脚本 Worker 入口：用户代码在本线程内编译执行，主线程只承担 xterm.* 的 RPC 服务。
// Worker 天然没有 DOM / __TAURI__ 桥，且可被主线程 terminate() 强制结束——
// 恶意死循环不再冻结界面；沙盒屏蔽清单在 Worker 内依然生效，网络由 CSP 兜底。
// 协议见 scriptExecutorHost.ts 的 MainToWorkerMessage / WorkerToMainMessage。
// 日志不走消息通道：脚本输出在 Worker 线程内直接打印到 Web 控制台，
// 带 [脚本名] 前缀，高频输出零 IPC 开销。

// tsconfig 只启用 DOM lib：用最小本地接口收窄 Worker 全局，不污染全局类型声明。
interface WorkerScope {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  importScripts?: (...urls: string[]) => void;
}

const workerScope = globalThis as unknown as WorkerScope;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

type StartRunMessage = Extract<MainToWorkerMessage, { type: "start" }>;

const pendingCalls = new Map<number, PendingCall>();
let setPaused: ((paused: boolean) => void) | undefined;
let nextCallId = 0;

function callRemote(method: string, args: unknown[]): Promise<unknown> {
  const id = (nextCallId += 1);
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    try {
      const message: WorkerToMainMessage = { type: "call", id, method, args };
      workerScope.postMessage(message);
    } catch (error) {
      pendingCalls.delete(id);
      reject(error);
    }
  });
}

function reportError(error: unknown): void {
  const message: WorkerToMainMessage = { type: "error", ...serializeScriptError(error) };
  workerScope.postMessage(message);
}

function startRun(message: StartRunMessage): void {
  const blockedTemplate = String(message.blockedTemplate || "");
  const scriptConsole = createScriptConsole(message.scriptName);
  const host = executeScript({
    code: message.code,
    scriptConsole,
    // Worker 的生死由主线程 terminate 决定，本地无需处理 aborted。
    abortedState: { aborted: false },
    formatBlockedMessage: (name) => blockedTemplate.split("{api}").join(name),
    createApi(runtime: ScriptRuntimeHandle) {
      const api: Record<string, unknown> = {
        session: Object.freeze({ ...(message.session || {}) }),
      };
      for (const method of message.methods || []) {
        if (method === "session") continue;
        // log 在 Worker 线程内直接打印到控制台；其余方法经 trackTask 托管，
        // 未被 await 的调用也会阻塞"完成"并把拒绝上报为运行失败。
        api[method] =
          method === "log"
            ? (...args: unknown[]) => scriptConsole.log(...args)
            : (...args: unknown[]) => runtime.trackTask(callRemote(method, args));
      }
      return api;
    },
  });
  setPaused = host.setPaused;
  host.done.then(
    () => {
      const doneMessage: WorkerToMainMessage = { type: "done" };
      workerScope.postMessage(doneMessage);
    },
    (error: unknown) => reportError(error),
  );
  host.failure.catch((error: unknown) => reportError(error));
}

workerScope.onmessage = (event: { data: unknown }) => {
  const message = parseMainToWorkerMessage(event.data);
  if (!message) return;
  if (message.type === "pause") {
    setPaused?.(message.paused);
    return;
  }
  if (message.type === "result") {
    const entry = pendingCalls.get(message.id);
    if (!entry) return;
    pendingCalls.delete(message.id);
    if (message.ok) {
      entry.resolve(message.value);
    } else {
      entry.reject(deserializeScriptError(message));
    }
    return;
  }
  try {
    startRun(message);
  } catch (error) {
    // 编译期错误（语法错误等）同步抛出，按运行失败上报。
    reportError(error);
  }
};
