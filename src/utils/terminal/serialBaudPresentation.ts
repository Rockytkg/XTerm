// 同一轮探测只等待一次状态行落屏。输出热路径只读取 pending，不创建任务。
export function createSerialBaudPresentation(
  waitForFlush: () => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  let current: {
    sessionId: string;
    pending: Promise<void> | null;
    resolve: () => void;
    started: boolean;
  } | null = null;

  function reset() {
    current?.resolve();
    current = null;
  }

  function sync(
    sessionId: string,
    state:
      | {
          status?: string;
          phase?: string;
          detectedBaudRate?: unknown;
          serialBaudError?: unknown;
        }
      | null
      | undefined,
  ) {
    if (!sessionId || state?.status !== "connected") {
      reset();
      return;
    }
    const detecting = state.phase === "serialBaudDetection";
    if (current?.sessionId !== sessionId || (detecting && current.started)) {
      reset();
      let resolve: () => void = () => {};
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      current = { sessionId, pending, resolve, started: false };
    }
    if (
      current.started ||
      detecting ||
      !(Number(state.detectedBaudRate) > 0 || state.serialBaudError)
    )
      return;
    const presentation = current;
    presentation.started = true;
    void waitForFlush()
      .catch(onError)
      .finally(() => {
        presentation.pending = null;
        presentation.resolve();
      });
  }

  return {
    sync,
    reset,
    get pending() {
      return current?.pending ?? null;
    },
  };
}
