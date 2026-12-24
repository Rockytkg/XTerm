import { onScopeDispose, ref } from "vue";
import { i18n } from "../i18n";
import { invokeLoggedIpc } from "../services/ipc/core";
import { registerRecordingBridge } from "../services/scripting/bridges";
import { createTerminalRecordingNormalizer } from "./terminalRecording";
import { timestampForFileName } from "./workspaceUtils";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.workspace.recording");

const RECORDING_APPEND_FLUSH_MS = 120;
const RECORDING_APPEND_MAX_CHARS = 32 * 1024;

function createBlankRecording() {
  return {
    active: false,
    closed: false,
    path: "",
    error: "",
    startedAt: "",
    operationId: 0,
    startingPromise: null,
    stoppingPromise: null,
    recordingWriteQueue: Promise.resolve(),
    pendingRecordingText: "",
    pendingRecordingTimer: null,
    recordingNormalizer: createTerminalRecordingNormalizer(),
  };
}

// ── session-scoped helpers ──────────────────────────────────────────

function queueAppend(session, path, data) {
  session.recordingWriteQueue = session.recordingWriteQueue
    .catch((previousError) => {
      logger.error("recording.write.failed", previousError);
    })
    .then(() => invokeLoggedIpc("session_recording_append", { request: { path, data } }));
  return session.recordingWriteQueue;
}

function appendToFile(session, path, data) {
  if (!path || !data) return Promise.resolve(true);
  return queueAppend(session, path, data).then(
    () => true,
    (error) => {
      logger.error("recording.append.failed", error);
      session.error = String(error);
      return false;
    },
  );
}

function clearTimer(session) {
  if (!session.pendingRecordingTimer) return;
  clearTimeout(session.pendingRecordingTimer);
  session.pendingRecordingTimer = null;
}

function flushPending(session) {
  clearTimer(session);
  const path = session.path;
  const data = session.pendingRecordingText;
  session.pendingRecordingText = "";
  if (!session.active || !path || !data) return Promise.resolve();
  return appendToFile(session, path, data).then((ok) => {
    if (!ok) session.active = false;
  });
}

function scheduleFlush(session) {
  if (session.pendingRecordingTimer) return;
  session.pendingRecordingTimer = setTimeout(() => {
    session.pendingRecordingTimer = null;
    void flushPending(session);
  }, RECORDING_APPEND_FLUSH_MS);
}

// ── public controller ───────────────────────────────────────────────

export function createWorkspaceRecordingController() {
  /** @type {Map<string, ReturnType<typeof createBlankRecording>>} */
  const recordings = new Map();
  const sessionRecordings = ref(new Map());

  function updateSnapshot() {
    const snapshot = new Map();
    for (const [id, session] of recordings) {
      snapshot.set(id, {
        active: session.active,
        path: session.path,
        error: session.error,
        startedAt: session.startedAt,
      });
    }
    sessionRecordings.value = snapshot;
  }

  function getSessionRecording(connectionId) {
    if (!connectionId) return null;
    return recordings.get(connectionId) ?? null;
  }

  function ensureSessionRecording(connectionId) {
    if (!connectionId) return null;
    let session = recordings.get(connectionId);
    if (!session || session.closed) {
      session = createBlankRecording();
      recordings.set(connectionId, session);
    }
    return session;
  }

  function isRecording(connectionId) {
    return !!getSessionRecording(connectionId)?.active;
  }

  // 返回值：成功为写入路径，用户取消或失败为空串（脚本侧据此区分"取消"）。
  async function startSessionRecording(connectionId) {
    if (!connectionId) {
      logger.warn("recording.start.no_connection_id");
      return "";
    }

    const session = ensureSessionRecording(connectionId);
    if (session.startingPromise) return session.startingPromise;

    const promise = (async () => {
      if (session.active || session.stoppingPromise) await stopSessionRecording(connectionId);
      if (session.closed || recordings.get(connectionId) !== session) return "";

      const operation = ++session.operationId;
      const startedAt = new Date();
      const selectedPath = await invokeLoggedIpc("session_recording_choose_file", {
        request: {
          defaultFileName: `${timestampForFileName(startedAt)}.txt`,
          title: i18n.global.t("recordingDialog.title"),
          textFilesLabel: i18n.global.t("recordingDialog.textFiles"),
          allFilesLabel: i18n.global.t("recordingDialog.allFiles"),
        },
      });

      // 选择文件期间会话被停止/关闭/移除：不得再把旧句柄写成活跃记录。
      if (
        session.closed ||
        recordings.get(connectionId) !== session ||
        session.operationId !== operation
      ) {
        return "";
      }
      if (!selectedPath) {
        recordings.delete(connectionId);
        updateSnapshot();
        return "";
      }

      logger.info("recording.start", connectionId, selectedPath);
      clearTimer(session);
      session.pendingRecordingText = "";
      session.recordingNormalizer.reset();
      session.active = true;
      session.path = selectedPath;
      session.error = "";
      session.startedAt = startedAt.toISOString();
      updateSnapshot();
      return selectedPath;
    })();

    session.startingPromise = promise;
    try {
      return await promise;
    } finally {
      if (session.startingPromise === promise) session.startingPromise = null;
    }
  }

  // 返回值：刚结束记录的写入路径；本就没有记录时为空串。
  function stopSessionRecording(connectionId) {
    const session = getSessionRecording(connectionId);
    if (!session) return Promise.resolve("");
    if (session.stoppingPromise) return session.stoppingPromise;

    // 立即使进行中的文件选择失效并置 inactive，阻止 flush 期间继续攒入新分块。
    session.operationId += 1;
    const path = session.path;
    session.active = false;
    clearTimer(session);
    const pending = session.pendingRecordingText;
    session.pendingRecordingText = "";

    const task = (async () => {
      if (path) {
        await appendToFile(session, path, pending);
        const tail = session.recordingNormalizer.normalize("", { flush: true });
        await appendToFile(session, path, tail);
      } else {
        session.recordingNormalizer.normalize("", { flush: true });
      }
      session.path = "";
      session.startedAt = "";
      if (!session.closed) session.error = "";
      session.recordingNormalizer.reset();
      if (!session.closed) updateSnapshot();
      return path;
    })();
    session.stoppingPromise = task;
    return task.finally(() => {
      if (session.stoppingPromise === task) session.stoppingPromise = null;
    });
  }

  async function toggleSessionRecording(connectionId) {
    const session = getSessionRecording(connectionId);
    if (session?.stoppingPromise) {
      await session.stoppingPromise;
      return false;
    }
    if (isRecording(connectionId)) {
      await stopSessionRecording(connectionId);
      return true;
    }
    return !!((await startSessionRecording(connectionId)) || "");
  }

  function recordTerminalChunk(connectionId, data) {
    if (!connectionId || !data) return;
    const session = getSessionRecording(connectionId);
    if (!session || !session.active || !session.path) return;

    const text = session.recordingNormalizer.normalize(data);
    if (!text) return;
    session.pendingRecordingText += text;
    if (session.pendingRecordingText.length >= RECORDING_APPEND_MAX_CHARS) {
      void flushPending(session);
      return;
    }
    scheduleFlush(session);
  }

  async function closeSessionRecording(connectionId) {
    const session = getSessionRecording(connectionId);
    if (!session) return;

    session.operationId += 1;
    await stopSessionRecording(connectionId);
    session.closed = true;
    recordings.delete(connectionId);
    updateSnapshot();
  }

  // 注册给脚本引擎：脚本经 recordingBridge 按会话 id 启停记录，
  // 路径仍由原生保存对话框决定。返回值是注销函数：store 作用域销毁
  // （HMR/测试重建）时必须注销，否则旧 controller 残留至下一次注册才覆盖。
  // 本函数在 store setup 中同步调用，onScopeDispose 绑定到 store 的作用域。
  const disposeRecordingBridge = registerRecordingBridge({
    start: startSessionRecording,
    stop: stopSessionRecording,
    isActive: isRecording,
  });
  onScopeDispose(() => {
    disposeRecordingBridge();
    // 作用域销毁不会等待异步停止：立即停掉定时器并作废在途启动，避免闭包被计时器常驻持有。
    for (const session of recordings.values()) {
      session.closed = true;
      session.active = false;
      session.operationId += 1;
      clearTimer(session);
      session.pendingRecordingText = "";
      session.recordingNormalizer.reset();
    }
    recordings.clear();
  });

  return {
    recordTerminalChunk,
    sessionRecordings,
    startSessionRecording,
    stopSessionRecording,
    toggleSessionRecording,
    closeSessionRecording,
  };
}
