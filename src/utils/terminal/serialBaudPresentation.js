// 同一轮探测只等待一次状态行落屏。输出热路径只读取 pending，不创建任务。
export function createSerialBaudPresentation(waitForFlush, onError) {
  let current = null;

  function reset() {
    current?.resolve();
    current = null;
  }

  function sync(sessionId, state) {
    if (!sessionId || state?.status !== "connected") {
      reset();
      return;
    }
    const detecting = state.phase === "serialBaudDetection";
    if (current?.sessionId !== sessionId || (detecting && current.started)) {
      reset();
      let resolve;
      const pending = new Promise((done) => {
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
