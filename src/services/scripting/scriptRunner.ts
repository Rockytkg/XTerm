import type { ScriptSessionInfo } from "./scriptApi.ts";
import { reactive, ref } from "vue";
import { i18n } from "../../i18n/index.ts";
import { createLogger } from "../../utils/logger.ts";
import { createRuntimeId } from "../../utils/runtimeIds.ts";
import { getScriptBridge } from "./bridges.ts";
import { createScriptApi } from "./scriptApi.ts";
import { ScriptStoppedError } from "./scriptErrors.ts";
import { createScriptRuntime } from "./scriptRuntime.ts";
import { createScriptExecutorHost } from "./scriptExecutorHost.ts";
import { createScriptConsole } from "./scriptConsole.ts";

const runnerLogger = createLogger("frontend.scripting.runner");

export const SCRIPT_RUN_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  PAUSED: "paused",
  DONE: "done",
  ERROR: "error",
  STOPPED: "stopped",
});

export type ScriptRunStatus = (typeof SCRIPT_RUN_STATUS)[keyof typeof SCRIPT_RUN_STATUS];

const MAX_RUN_HISTORY = 50;
const MAX_QUEUED_RUNS_PER_SESSION = 20;

export interface ScriptRunRecord {
  runId: string;
  scriptId: string;
  scriptName: string;
  targetSessionId: string;
  targetLabel: string;
  status: ScriptRunStatus;
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  error: string;
  aborted: boolean;
}

export type { ScriptSessionInfo };

export interface ScriptRunContextInput {
  targetSessionId?: string;
  targetLabel?: string;
  sessionInfo?: ScriptSessionInfo;
}

interface ScriptRunJobContext {
  targetSessionId: string;
  targetLabel: string;
  sessionInfo: ScriptSessionInfo;
}

interface ScriptRunLifecycle {
  cleanups: Array<() => unknown>;
  failPending: (() => void) | null;
  failRuntime: ((error: unknown) => void) | null;
  finished: boolean;
  setPaused?: (paused: boolean) => void;
}

interface ScriptRunJob {
  run: ScriptRunRecord;
  script: { id: string; name: string; code: string };
  context: ScriptRunJobContext;
  finished: Promise<ScriptRunRecord>;
  resolve: (value: ScriptRunRecord) => void;
  lifecycle: ScriptRunLifecycle | null;
  queue: SessionQueue | null;
}

interface SessionQueue {
  sessionId: string;
  pending: ScriptRunJob[];
  draining: boolean;
}

// 所有运行记录（含历史），视图据此渲染运行状态。
export const scriptRuns = ref<ScriptRunRecord[]>([]);
const runControls = new Map<string, ScriptRunJob>();
const sessionQueues = new Map<string, SessionQueue>();

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error || i18n.global.t("scripts.errors.unknownError"));
}

export function isActiveRun(run: ScriptRunRecord): boolean {
  return run.status === SCRIPT_RUN_STATUS.QUEUED || isExecuting(run);
}

export function isExecuting(run: ScriptRunRecord): boolean {
  return run.status === SCRIPT_RUN_STATUS.RUNNING || run.status === SCRIPT_RUN_STATUS.PAUSED;
}

function trimRunHistory(): void {
  const activeRuns = scriptRuns.value.filter(isActiveRun);
  const history = scriptRuns.value.filter((run) => !isActiveRun(run));
  const historyLimit = Math.max(0, MAX_RUN_HISTORY - activeRuns.length);
  scriptRuns.value = [...activeRuns, ...history.slice(0, historyLimit)];
}

function createRunJob(
  script: { id?: string; name?: string; code?: string } | null | undefined,
  context: ScriptRunContextInput | null | undefined,
  sessionId: string,
): ScriptRunJob {
  const run = reactive<ScriptRunRecord>({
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
  let resolve: (value: ScriptRunRecord) => void = () => {};
  const finished = new Promise<ScriptRunRecord>((complete) => {
    resolve = complete;
  });
  return {
    run,
    script: { id: run.scriptId, name: run.scriptName, code: String(script?.code || "") },
    context: {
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

function settleRun(job: ScriptRunJob, status: ScriptRunStatus, error = ""): void {
  if (!isActiveRun(job.run)) return;
  job.run.status = status;
  job.run.error = error;
  job.run.endedAt = Date.now();
  runControls.delete(job.run.runId);
  trimRunHistory();
  job.resolve(job.run);
}

function stopQueuedRun(job: ScriptRunJob): boolean {
  if (job.run.status !== SCRIPT_RUN_STATUS.QUEUED || !job.queue) return false;
  const index = job.queue.pending.indexOf(job);
  if (index < 0) return false;
  job.queue.pending.splice(index, 1);
  settleRun(job, SCRIPT_RUN_STATUS.STOPPED);
  return true;
}

function drainSessionQueue(queue: SessionQueue): void {
  if (queue.draining) return;
  queue.draining = true;
  void (async () => {
    while (queue.pending.length) {
      const job = queue.pending.shift();
      if (!job || job.run.status !== SCRIPT_RUN_STATUS.QUEUED) continue;
      job.run.status = SCRIPT_RUN_STATUS.RUNNING;
      job.run.startedAt = Date.now();
      try {
        await executeScriptJob(job);
      } catch (error) {
        runnerLogger.error("run.unhandled.failure", error);
        settleRun(job, SCRIPT_RUN_STATUS.ERROR, errorMessage(error));
      }
    }
  })()
    .catch((error: unknown) => runnerLogger.error("queue.failed", error))
    .finally(() => {
      queue.draining = false;
      if (queue.pending.length) {
        drainSessionQueue(queue);
      } else if (sessionQueues.get(queue.sessionId) === queue) {
        sessionQueues.delete(queue.sessionId);
      }
    });
}

// 在指定终端会话上执行脚本；返回运行记录（status 为 done/error/stopped）。
export function runScript(
  script: { id?: string; name?: string; code?: string } | null | undefined,
  context?: ScriptRunContextInput | null,
): Promise<ScriptRunRecord> {
  return startScript(script, context).finished;
}

export function startScript(
  script: { id?: string; name?: string; code?: string } | null | undefined,
  context?: ScriptRunContextInput | null,
): { run: ScriptRunRecord; finished: Promise<ScriptRunRecord> } {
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

async function executeScriptJob(job: ScriptRunJob): Promise<ScriptRunRecord> {
  const { run, script, context } = job;
  const lifecycle: ScriptRunLifecycle = {
    cleanups: [],
    failPending: null,
    failRuntime: null,
    finished: false,
  };
  job.lifecycle = lifecycle;

  const finish = async (status: ScriptRunStatus, error = "") => {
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
      code: script.code || "",
      api,
      run,
      hostRuntime: runtime,
      scriptConsole,
      scriptName: run.scriptName,
      formatBlockedMessage: (name: string) =>
        i18n.global.t("scripts.errors.blockedApi", { api: name }),
    });
    lifecycle.cleanups.push(host.dispose);
    lifecycle.setPaused = (paused: boolean) => {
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
      (error instanceof Error && error.name === "ScriptStoppedError")
    ) {
      await finish(SCRIPT_RUN_STATUS.STOPPED);
    } else {
      runnerLogger.warn("run.failed", error);
      await finish(SCRIPT_RUN_STATUS.ERROR, errorMessage(error));
    }
  }
  return run;
}

export function setScriptPaused(runId: string, paused: boolean): boolean {
  const job = runControls.get(runId);
  if (!job?.lifecycle?.setPaused || job.lifecycle.finished || job.run.aborted) return false;
  job.lifecycle.setPaused(paused);
  job.run.status = paused ? SCRIPT_RUN_STATUS.PAUSED : SCRIPT_RUN_STATUS.RUNNING;
  return true;
}

export function stopScript(runId: string): boolean {
  const job = runControls.get(runId);
  if (!job) return false;
  if (stopQueuedRun(job)) return true;
  if (!isExecuting(job.run) || job.lifecycle?.finished || job.run.aborted) return false;
  job.run.aborted = true;
  job.lifecycle?.failPending?.();
  job.lifecycle?.failRuntime?.(new ScriptStoppedError());
  return true;
}
