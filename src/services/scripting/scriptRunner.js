import { reactive, ref } from "vue";
import { i18n } from "../../i18n/index.js";
import { createLogger } from "../../utils/logger.js";
import { createRuntimeId } from "../../utils/runtimeIds.js";
import { getScriptBridge } from "./bridges.js";
import { createScriptApi, stripAnsi } from "./scriptApi.js";
import { ScriptStoppedError } from "./scriptErrors.js";
import { createScriptRuntime } from "./scriptRuntime.js";
import { createScriptExecutorHost } from "./scriptExecutorHost.js";
import { createScriptConsole } from "./scriptConsole.js";

// 兼容既有引用：stripAnsi 仍由运行器导出；错误类型从共享错误模块导入。
export { ScriptStoppedError, stripAnsi };

const runnerLogger = createLogger("frontend.scripting.runner");

export const SCRIPT_RUN_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  PAUSED: "paused",
  DONE: "done",
  ERROR: "error",
  STOPPED: "stopped",
});

const MAX_RUN_HISTORY = 50;
const MAX_QUEUED_RUNS_PER_SESSION = 20;

// 所有运行记录（含历史），视图据此渲染运行状态。
export const scriptRuns = ref([]);
const runControls = new Map();
const sessionQueues = new Map();

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error || i18n.global.t("scripts.errors.unknownError"));
}

export function isActiveRun(run) {
  return run.status === SCRIPT_RUN_STATUS.QUEUED || isExecuting(run);
}

export function isExecuting(run) {
  return run.status === SCRIPT_RUN_STATUS.RUNNING || run.status === SCRIPT_RUN_STATUS.PAUSED;
}

function trimRunHistory() {
  const activeRuns = scriptRuns.value.filter(isActiveRun);
  const history = scriptRuns.value.filter((run) => !isActiveRun(run));
  const historyLimit = Math.max(0, MAX_RUN_HISTORY - activeRuns.length);
  scriptRuns.value = [...activeRuns, ...history.slice(0, historyLimit)];
}

function createRunJob(script, context, sessionId) {
  const run = reactive({
    runId: createRuntimeId(),
    scriptId: script?.id || "",
    scriptName: script?.name || "",
    targetSessionId: sessionId,
    targetLabel: context?.targetLabel || "",
    status: SCRIPT_RUN_STATUS.QUEUED,
    queuedAt: Date.now(),
    startedAt: 0,
    endedAt: 0,
    error: "",
    aborted: false,
  });
  let resolve;
  const finished = new Promise((complete) => {
    resolve = complete;
  });
  return {
    run,
    script: { id: run.scriptId, name: run.scriptName, code: String(script?.code || "") },
    context: {
      ...context,
      targetSessionId: sessionId,
      targetLabel: run.targetLabel,
      sessionInfo: context?.sessionInfo ? { ...context.sessionInfo } : {},
    },
    finished,
    resolve,
    lifecycle: null,
    queue: null,
  };
}

function settleRun(job, status, error = "") {
  if (!isActiveRun(job.run)) return;
  job.run.status = status;
  job.run.error = error;
  job.run.endedAt = Date.now();
  runControls.delete(job.run.runId);
  trimRunHistory();
  job.resolve(job.run);
}

function stopQueuedRun(job) {
  if (job.run.status !== SCRIPT_RUN_STATUS.QUEUED || !job.queue) return false;
  const index = job.queue.pending.indexOf(job);
  if (index < 0) return false;
  job.queue.pending.splice(index, 1);
  settleRun(job, SCRIPT_RUN_STATUS.STOPPED);
  return true;
}

function drainSessionQueue(queue) {
  if (queue.draining) return;
  queue.draining = true;
  void (async () => {
    while (queue.pending.length) {
      const job = queue.pending.shift();
      if (job.run.status !== SCRIPT_RUN_STATUS.QUEUED) continue;
      job.run.status = SCRIPT_RUN_STATUS.RUNNING;
      job.run.startedAt = Date.now();
      try {
        await executeScript(job);
      } catch (error) {
        runnerLogger.error("run.unhandled.failure", error);
        settleRun(job, SCRIPT_RUN_STATUS.ERROR, errorMessage(error));
      }
    }
  })()
    .catch((error) => runnerLogger.error("queue.failed", error))
    .finally(() => {
      queue.draining = false;
      if (queue.pending.length) {
        drainSessionQueue(queue);
      } else if (sessionQueues.get(queue.sessionId) === queue) {
        sessionQueues.delete(queue.sessionId);
      }
    });
}

/**
 * 在指定终端会话上执行脚本。
 * @param {object} script { id, name, code }
 * @param {object} context { targetSessionId: 前端会话（tab）id, targetLabel: 展示用会话名 }
 * @returns {Promise<object>} 运行记录（status 为 done/error/stopped）
 */
export function runScript(script, context) {
  return startScript(script, context).finished;
}

export function startScript(script, context) {
  const sessionId = context?.targetSessionId || "";
  const job = createRunJob(script, context, sessionId);
  const handle = { run: job.run, finished: job.finished };
  scriptRuns.value = [job.run, ...scriptRuns.value];
  trimRunHistory();

  if (!sessionId) {
    settleRun(job, SCRIPT_RUN_STATUS.ERROR, i18n.global.t("scripts.errors.targetUnavailable"));
    return handle;
  }

  let queue = sessionQueues.get(sessionId);
  if (!queue) {
    queue = { sessionId, pending: [], draining: false };
    sessionQueues.set(sessionId, queue);
  }
  if (queue.pending.length >= MAX_QUEUED_RUNS_PER_SESSION) {
    settleRun(job, SCRIPT_RUN_STATUS.ERROR, i18n.global.t("scripts.errors.queueFull"));
    return handle;
  }

  job.queue = queue;
  runControls.set(job.run.runId, job);
  queue.pending.push(job);
  drainSessionQueue(queue);
  return handle;
}

async function executeScript(job) {
  const { run, script, context } = job;
  const lifecycle = {
    cleanups: [],
    failPending: null,
    failRuntime: null,
    finished: false,
  };
  job.lifecycle = lifecycle;

  const finish = async (status, error = "") => {
    if (lifecycle.finished) return;
    lifecycle.finished = true;
    for (const cleanup of lifecycle.cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (cleanupError) {
        runnerLogger.warn("run.cleanup.failed", cleanupError);
      }
    }
    settleRun(job, status, error);
  };

  if (!run.targetSessionId || !getScriptBridge(run.targetSessionId)) {
    await finish(SCRIPT_RUN_STATUS.ERROR, i18n.global.t("scripts.errors.targetUnavailable"));
    return run;
  }

  try {
    // 主线程运行时：托管 API 侧的后台调用（未被 await 的 xterm.* 也纳入完成判定）；
    // 脚本主体由 Worker 运行，停止时可 terminate；仅 Node 测试环境使用直连执行。
    // 脚本日志（xterm.log / console.*）经 scriptConsole 直接打印到 Web 控制台。
    const scriptConsole = createScriptConsole(run.scriptName);
    const runtime = createScriptRuntime(run, scriptConsole);
    lifecycle.cleanups.push(runtime.dispose);
    lifecycle.failRuntime = runtime.fail;
    const api = createScriptApi({
      run,
      context,
      lifecycle,
      runtime,
      log: scriptConsole.log,
    });
    runnerLogger.info("run.started", { script: run.scriptName, target: run.targetLabel });

    const host = createScriptExecutorHost({
      code: script?.code || "",
      api,
      run,
      hostRuntime: runtime,
      scriptConsole,
      scriptName: run.scriptName,
      formatBlockedMessage: (name) => i18n.global.t("scripts.errors.blockedApi", { api: name }),
    });
    lifecycle.cleanups.push(host.dispose);
    lifecycle.setPaused = (paused) => {
      host.setPaused(paused);
      runtime.setPaused(paused);
    };

    const execution = (async () => {
      await host.finished;
      await runtime.waitForBackgroundWork();
      while (runtime.paused) await runtime.paused;
    })();
    await Promise.race([execution, runtime.failure]);
    await finish(run.aborted ? SCRIPT_RUN_STATUS.STOPPED : SCRIPT_RUN_STATUS.DONE);
  } catch (error) {
    // Worker 路径的错误经消息通道返回，ScriptStoppedError 只能靠 name 识别。
    if (
      run.aborted ||
      error instanceof ScriptStoppedError ||
      error?.name === "ScriptStoppedError"
    ) {
      await finish(SCRIPT_RUN_STATUS.STOPPED);
    } else {
      runnerLogger.warn("run.failed", error);
      await finish(SCRIPT_RUN_STATUS.ERROR, errorMessage(error));
    }
  }
  return run;
}

export function setScriptPaused(runId, paused) {
  const job = runControls.get(runId);
  if (!job?.lifecycle?.setPaused || job.lifecycle.finished || job.run.aborted) return false;
  job.lifecycle.setPaused(paused);
  job.run.status = paused ? SCRIPT_RUN_STATUS.PAUSED : SCRIPT_RUN_STATUS.RUNNING;
  return true;
}

export function stopScript(runId) {
  const job = runControls.get(runId);
  if (!job) return false;
  if (stopQueuedRun(job)) return true;
  if (!isExecuting(job.run) || job.lifecycle?.finished || job.run.aborted) return false;
  job.run.aborted = true;
  job.lifecycle?.failPending?.();
  job.lifecycle?.failRuntime?.(new ScriptStoppedError());
  return true;
}
