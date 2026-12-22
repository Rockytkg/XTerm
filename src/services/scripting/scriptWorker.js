import { executeScript } from "./scriptExecutor.js";
import { deserializeScriptError, serializeScriptError } from "./scriptErrors.js";
import { createScriptConsole } from "./scriptConsole.js";

// 脚本 Worker 入口：用户代码在本线程内编译执行，主线程只承担 xterm.* 的 RPC 服务。
// Worker 天然没有 DOM / __TAURI__ 桥，且可被主线程 terminate() 强制结束——
// 恶意死循环不再冻结界面；沙盒屏蔽清单在 Worker 内依然生效，网络由 CSP 兜底。
// 协议：
//   main → worker: { type: "start", code, methods, session, scriptName, blockedTemplate }
//                  { type: "pause", paused }
//                  { type: "result", id, ok, value | name, message, code }
//   worker → main: { type: "call", id, method, args }
//                  { type: "done" } | { type: "error", name, message, code }
// 日志不走消息通道：脚本输出在 Worker 线程内直接打印到 Web 控制台，
// 带 [脚本名] 前缀，高频输出零 IPC 开销。

const pendingCalls = new Map();
let setPaused;
let nextCallId = 0;

function callRemote(method, args) {
  const id = (nextCallId += 1);
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    try {
      self.postMessage({ type: "call", id, method, args });
    } catch (error) {
      pendingCalls.delete(id);
      reject(error);
    }
  });
}

function reportError(error) {
  self.postMessage({ type: "error", ...serializeScriptError(error) });
}

function startRun(message) {
  const blockedTemplate = String(message.blockedTemplate || "");
  const scriptConsole = createScriptConsole(message.scriptName);
  const host = executeScript({
    code: message.code,
    scriptConsole,
    // Worker 的生死由主线程 terminate 决定，本地无需处理 aborted。
    abortedState: { aborted: false },
    formatBlockedMessage: (name) => blockedTemplate.split("{api}").join(name),
    createApi(runtime) {
      const api = { session: Object.freeze({ ...(message.session || {}) }) };
      for (const method of message.methods || []) {
        if (method === "session") continue;
        // log 在 Worker 线程内直接打印到控制台；其余方法经 trackTask 托管，
        // 未被 await 的调用也会阻塞"完成"并把拒绝上报为运行失败。
        api[method] =
          method === "log"
            ? (...args) => scriptConsole.log(...args)
            : (...args) => runtime.trackTask(callRemote(method, args));
      }
      return api;
    },
  });
  setPaused = host.setPaused;
  host.done.then(
    () => self.postMessage({ type: "done" }),
    (error) => reportError(error),
  );
  host.failure.catch((error) => reportError(error));
}

self.onmessage = (event) => {
  const message = event.data || {};
  if (message.type === "pause") return setPaused?.(message.paused);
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
  if (message.type !== "start") return;
  try {
    startRun(message);
  } catch (error) {
    // 编译期错误（语法错误等）同步抛出，按运行失败上报。
    reportError(error);
  }
};
