import {
  createTerminalSessionRuntimeController,
  TERMINAL_SESSION_RUNTIME_EVENTS,
} from "../utils/terminal/TerminalSessionRuntimeController.ts";
import type { TerminalSessionRuntimeOptions } from "../utils/terminal/TerminalSessionRuntimeController.ts";

export function useTerminalSessionRuntime({
  drainOutput,
  dropOutput,
  getContext,
  logger,
  onInputError,
  onSessionData,
  queueResizeSync,
  releaseStatus,
  setActiveSessionChannel,
  transport,
  writeStatus,
}: TerminalSessionRuntimeOptions & { onSessionData: (payload: any) => void }) {
  const controller = createTerminalSessionRuntimeController({
    drainOutput,
    dropOutput,
    getContext,
    logger,
    onInputError,
    queueResizeSync,
    releaseStatus,
    setActiveSessionChannel,
    transport,
    writeStatus,
  });
  const stopSessionData = controller.on(
    TERMINAL_SESSION_RUNTIME_EVENTS.SESSION_DATA,
    onSessionData,
  );

  return {
    controller,
    dispose() {
      stopSessionData?.();
    },
  };
}
