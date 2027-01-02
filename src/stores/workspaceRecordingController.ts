import { onScopeDispose, ref } from "vue";
import { i18n } from "../i18n/index.ts";
import { appendSessionRecording, chooseSessionRecordingFile } from "../services/recording.ts";
import { registerRecordingBridge } from "../services/scripting/bridges.ts";
import { createTerminalRecordingNormalizer } from "./terminalRecording.ts";
import { createLogger } from "../utils/logger.ts";
function timestampForFileName(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

const logger = createLogger("frontend.workspace.recording");

const RECORDING_APPEND_FLUSH_MS = 120;
const RECORDING_APPEND_MAX_CHARS = 32 * 1024;

type RecordingState = {
  active: boolean;
  closed: boolean;
  path: string;
  error: string;
  startedAt: string;
  operationId: number;
  startingPromise: Promise<string> | null;
  stoppingPromise: Promise<string> | null;
  recordingWriteQueue: Promise<unknown>;
  pendingRecordingText: string;
  pendingRecordingTimer: ReturnType<typeof setTimeout> | null;
  recordingNormalizer: ReturnType<typeof createTerminalRecordingNormalizer>;
};

export type SessionRecordingSnapshot = Pick<
  RecordingState,
  "active" | "path" | "error" | "startedAt"
>;

function createBlankRecording(): RecordingState {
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

function queueAppend(session: RecordingState, path: string, data: string): Promise<unknown> {
  session.recordingWriteQueue = session.recordingWriteQueue
    .catch((previousError: unknown) => {
      logger.error("recording.write.failed", previousError);
    })
    .then(() => appendSessionRecording({ path, data }));
  return session.recordingWriteQueue;
}

function appendToFile(session: RecordingState, path: string, data: string): Promise<boolean> {
  if (!path || !data) return Promise.resolve(true);
  return queueAppend(session, path, data).then(
    () => true,
    (error: unknown) => {
      logger.error("recording.append.failed", error);
      session.error = String(error);
      return false;
    },
  );
}

function clearTimer(session: RecordingState) {
  if (!session.pendingRecordingTimer) return;
  clearTimeout(session.pendingRecordingTimer);
  session.pendingRecordingTimer = null;
}

function flushPending(session: RecordingState): Promise<void> {
  clearTimer(session);
  const path = session.path;
  const data = session.pendingRecordingText;
  session.pendingRecordingText = "";
  if (!session.active || !path || !data) return Promise.resolve();
  return appendToFile(session, path, data).then((ok) => {
    if (!ok) session.active = false;
  });
}

function scheduleFlush(session: RecordingState) {
  if (session.pendingRecordingTimer) return;
  session.pendingRecordingTimer = setTimeout(() => {
    session.pendingRecordingTimer = null;
    void flushPending(session);
  }, RECORDING_APPEND_FLUSH_MS);
}

export function createWorkspaceRecordingController() {
  // key 为前端会话 id（tab key），与脚本录制桥和标签 recordingActive 入参一致。
  const recordings = new Map<string, RecordingState>();
  const sessionRecordings = ref(new Map<string, SessionRecordingSnapshot>());

  function updateSnapshot() {
    const snapshot = new Map<string, SessionRecordingSnapshot>();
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

  function getSessionRecording(sessionId: string): RecordingState | null {
    if (!sessionId) return null;
    return recordings.get(sessionId) ?? null;
  }

  function ensureSessionRecording(sessionId: string): RecordingState | null {
    if (!sessionId) return null;
    let session = recordings.get(sessionId);
    if (!session || session.closed) {
      session = createBlankRecording();
      recordings.set(sessionId, session);
    }
    return session;
  }

  function isRecording(sessionId: string): boolean {
    return !!getSessionRecording(sessionId)?.active;
  }

  // 返回值：成功为写入路径，用户取消或失败为空串（脚本侧据此区分"取消"）。
  async function startSessionRecording(sessionId: string): Promise<string> {
    if (!sessionId) {
      logger.warn("recording.start.no_session_id");
      return "";
    }

    const session = ensureSessionRecording(sessionId);
    if (!session) return "";
    if (session.startingPromise) return session.startingPromise;

    const promise = (async () => {
      if (session.active || session.stoppingPromise) await stopSessionRecording(sessionId);
      if (session.closed || recordings.get(sessionId) !== session) return "";

      const operation = ++session.operationId;
      const startedAt = new Date();
      const selectedPath = await chooseSessionRecordingFile({
        defaultFileName: `${timestampForFileName(startedAt)}.txt`,
        title: i18n.global.t("recordingDialog.title"),
        textFilesLabel: i18n.global.t("recordingDialog.textFiles"),
        allFilesLabel: i18n.global.t("recordingDialog.allFiles"),
      });

      // 选择文件期间会话被停止/关闭/移除：不得再把旧句柄写成活跃记录。
      if (
        session.closed ||
        recordings.get(sessionId) !== session ||
        session.operationId !== operation
      ) {
        return "";
      }
      if (!selectedPath) {
        recordings.delete(sessionId);
        updateSnapshot();
        return "";
      }

      logger.info("recording.start", { sessionId, path: selectedPath });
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
  function stopSessionRecording(sessionId: string): Promise<string> {
    const session = getSessionRecording(sessionId);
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

  async function toggleSessionRecording(sessionId: string): Promise<boolean> {
    const session = getSessionRecording(sessionId);
    if (session?.stoppingPromise) {
      await session.stoppingPromise;
      return false;
    }
    if (isRecording(sessionId)) {
      await stopSessionRecording(sessionId);
      return true;
    }
    return !!((await startSessionRecording(sessionId)) || "");
  }

  function recordTerminalChunk(sessionId: string, data: string) {
    if (!sessionId || !data) return;
    const session = getSessionRecording(sessionId);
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

  async function closeSessionRecording(sessionId: string): Promise<void> {
    const session = getSessionRecording(sessionId);
    if (!session) return;

    session.operationId += 1;
    await stopSessionRecording(sessionId);
    session.closed = true;
    recordings.delete(sessionId);
    updateSnapshot();
  }

  // 注册给脚本引擎：脚本经 recordingBridge 按前端会话 id 启停记录，
  // 路径仍由原生保存对话框决定。store 作用域销毁（HMR/测试重建）时注销，
  // 并立即停掉定时器、作废在途启动，避免闭包被计时器常驻持有。
  const disposeRecordingBridge = registerRecordingBridge({
    start: startSessionRecording,
    stop: stopSessionRecording,
    isActive: isRecording,
  });
  onScopeDispose(() => {
    disposeRecordingBridge();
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
    toggleSessionRecording,
    closeSessionRecording,
  };
}
