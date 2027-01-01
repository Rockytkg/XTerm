export const MAIN_WINDOW_GATE_TIMEOUT_MS = 8000;
export const MAIN_WINDOW_REVEAL_TIMEOUT_MS = 3000;

class StartupTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`${label} exceeded ${timeoutMs}ms`);
    this.name = "StartupTimeoutError";
  }
}

function withTimeout(work, timeoutMs, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StartupTimeoutError(label, timeoutMs)), timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * 主窗口显窗编排：启动门控 → 门控失败回调（若需展示错误浮层）→ 同步样式与原生背景色 → 单次后端显窗。
 *
 * 显窗前严禁等待 requestAnimationFrame：WebKitGTK 对隐藏窗口挂起 rAF，先等帧再显窗会死锁。
 * 样式解析由 syncWindowBackground 内的 getComputedStyle 同步强制完成，无需字体/样式轮询。
 * onGateError 在显窗前执行，确保错误浮层随首帧呈现而不闪现半成品界面；显窗只调用一次 revealWindow。
 */
export async function prepareAndRevealMainWindow({
  runGate,
  onGateError = () => {},
  syncWindowBackground,
  revealWindow,
  gateTimeoutMs = MAIN_WINDOW_GATE_TIMEOUT_MS,
  revealTimeoutMs = MAIN_WINDOW_REVEAL_TIMEOUT_MS,
}) {
  const outcome = { backgroundError: null, revealError: null };

  try {
    await withTimeout(Promise.resolve().then(runGate), gateTimeoutMs, "startup gate");
  } catch (error) {
    onGateError(error instanceof StartupTimeoutError, error);
  }

  try {
    syncWindowBackground();
  } catch (error) {
    outcome.backgroundError = error;
  }

  try {
    await withTimeout(Promise.resolve().then(revealWindow), revealTimeoutMs, "window reveal");
  } catch (error) {
    outcome.revealError = error;
  }

  return outcome;
}
