const MAIN_WINDOW_GATE_TIMEOUT_MS = 8000;

class StartupTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} exceeded ${timeoutMs}ms`);
    this.name = "StartupTimeoutError";
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StartupTimeoutError(label, timeoutMs)), timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export interface PrepareAndRevealMainWindowOptions {
  runGate: () => unknown;
  onGateError?: (timedOut: boolean, error: unknown) => void;
  syncWindowBackground: () => void;
  revealWindow: () => unknown | Promise<unknown>;
  gateTimeoutMs?: number;
}

export interface RevealOutcome {
  backgroundError: unknown;
  revealError: unknown;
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
}: PrepareAndRevealMainWindowOptions): Promise<RevealOutcome> {
  const outcome: RevealOutcome = { backgroundError: null, revealError: null };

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
    // 显窗幂等且后端另有看门狗；这里再叠超时不取消后端调用，只会误报 revealError。
    await revealWindow();
  } catch (error) {
    outcome.revealError = error;
  }

  return outcome;
}
