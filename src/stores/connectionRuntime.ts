import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.workspace.connection_runtime");

const PHASE_IDLE = "idle";
const PHASE_OPENING = "opening";
const PHASE_CLOSING = "closing";

type RuntimePhase = typeof PHASE_IDLE | typeof PHASE_OPENING | typeof PHASE_CLOSING;

type RuntimeEntry = {
  phase: RuntimePhase;
  attemptToken: number | null;
};

export type ConnectionRuntime = ReturnType<typeof createConnectionRuntime>;

export function createConnectionRuntime() {
  // key 为前端会话 id（tab key），一个前端会话对应一次进行中的后端连接尝试。
  const phases = new Map<string, RuntimeEntry>();
  let nextAttemptToken = 1;

  function phase(frontendSessionId: string): RuntimePhase {
    return phases.get(frontendSessionId)?.phase || PHASE_IDLE;
  }

  function begin(frontendSessionId: string): number | null {
    if (phase(frontendSessionId) === PHASE_CLOSING) {
      logger.warn("connection.begin.refused", {
        frontendSessionId,
        reason: "close_in_progress",
      });
      return null;
    }
    const attemptToken = nextAttemptToken++;
    phases.set(frontendSessionId, { phase: PHASE_OPENING, attemptToken });
    logger.info("connection.begin", { frontendSessionId, attemptToken });
    return attemptToken;
  }

  function cancel(frontendSessionId: string, attemptToken?: number | null): boolean {
    const current = phases.get(frontendSessionId);
    if (attemptToken != null && current?.attemptToken !== attemptToken) return false;
    phases.set(frontendSessionId, {
      phase: PHASE_CLOSING,
      attemptToken: current?.attemptToken ?? attemptToken ?? null,
    });
    logger.warn("connection.cancel", {
      frontendSessionId,
      attemptToken: current?.attemptToken ?? null,
    });
    return true;
  }

  function closeComplete(frontendSessionId: string): void {
    const previous = phase(frontendSessionId);
    phases.delete(frontendSessionId);
    if (previous !== PHASE_IDLE) {
      logger.info("connection.close_complete", { frontendSessionId });
    }
  }

  function isCurrent(frontendSessionId: string, attemptToken?: number | null): boolean {
    const current = phases.get(frontendSessionId);
    return (
      current?.phase === PHASE_OPENING &&
      (attemptToken == null || current.attemptToken === attemptToken)
    );
  }

  function isPending(frontendSessionId: string): boolean {
    return phase(frontendSessionId) === PHASE_OPENING;
  }

  function finish(frontendSessionId: string, attemptToken?: number | null): void {
    const current = phases.get(frontendSessionId);
    if (
      current?.phase !== PHASE_OPENING ||
      (attemptToken != null && current.attemptToken !== attemptToken)
    ) {
      logger.debug("connection.finish.ignored", {
        frontendSessionId,
        phase: phase(frontendSessionId),
      });
      return;
    }
    phases.delete(frontendSessionId);
    logger.info("connection.finish", { frontendSessionId, attemptToken: current.attemptToken });
  }

  return {
    begin,
    cancel,
    closeComplete,
    finish,
    isCurrent,
    isPending,
  };
}
