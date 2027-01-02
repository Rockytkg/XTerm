const DEFAULT_PRESENTATION_TIMEOUT_MS = 3_000;

export type PresentationWaitResult = "invalid" | "superseded" | "ready" | "timeout" | "cancelled";

type Waiter = {
  resolve: (result: PresentationWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type TerminalPresentationGate = ReturnType<typeof createTerminalPresentationGate>;

export function createTerminalPresentationGate({
  timeoutMs = DEFAULT_PRESENTATION_TIMEOUT_MS,
}: { timeoutMs?: number } = {}) {
  const waiters = new Map<string, Waiter>();

  function finish(sessionId: string, result: PresentationWaitResult): boolean {
    const waiter = waiters.get(sessionId);
    if (!waiter) return false;
    waiters.delete(sessionId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
    return true;
  }

  function wait(sessionId: string): Promise<PresentationWaitResult> {
    if (!sessionId) return Promise.resolve("invalid");
    finish(sessionId, "superseded");
    return new Promise<PresentationWaitResult>((resolve) => {
      const timer = setTimeout(() => finish(sessionId, "timeout"), timeoutMs);
      waiters.set(sessionId, { resolve, timer });
    });
  }

  function ready(sessionId: string): boolean {
    return finish(sessionId, "ready");
  }

  function cancel(sessionId: string): boolean {
    return finish(sessionId, "cancelled");
  }

  function dispose(): void {
    for (const sessionId of [...waiters.keys()]) cancel(sessionId);
  }

  return { cancel, dispose, ready, wait };
}
